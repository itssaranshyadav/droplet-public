-- Everything the goal screen could show but could not compute.
--
-- v_goal_state answers "what may I spend this week". It cannot answer "will I land on
-- the target", because that needs the money not yet moved: commitments still to post
-- and stipends still to arrive. Both live in tables the client never reads, and the
-- arithmetic joining them to the allowance identity does not belong in the client
-- either -- same reason the identity itself does not.
--
-- The identity that makes this work:
--
--   sum of every future weekly allowance
--     = (baseline - drift*7/remaining_days) * remaining_days/7
--     = baseline * remaining_days/7 - drift
--
-- so the whole remaining discretionary budget is one subtraction, already carrying the
-- drift correction. No week-by-week simulation, and no second place for the identity to
-- be got wrong.
--
-- Then spent_this_week comes off it. remaining_days is anchored to the current week's
-- effective start, not to today -- that is what holds the weekly allowance steady across
-- a week, and it means the sum above still contains days already lived and already paid
-- for out of cash. Without this subtraction the projection double-counts the current
-- week's spend and reports a landing that low by exactly it.
--
-- Cross-check built in: pool_left_minor reaches the same figure the other way, from the
-- whole-horizon pool less everything spent to date, with no reference to drift. The two
-- agree by algebra -- drift is just spend-minus-prorated-baseline over elapsed weeks --
-- but not to the paise: each elapsed week rounds its own prorated baseline, so they can
-- separate by up to half a paise per elapsed week, bounded by about 8 paise across the
-- whole horizon. A divergence in rupees is a defect; a divergence in paise is rounding.
--
-- Landing figure includes the Splitwise position because the goal's own derivation did:
-- PRD 6A counts the 6,464.00 receivable inside `available`. Excluding it here would
-- report a shortfall against a target that was set assuming it.

-- Idempotent, so this file can be re-applied to a database that already has the view
-- without db push failing on "relation already exists". The column set is also not
-- stable across edits, which rules out create-or-replace.
drop view if exists v_goal_projection;

create view v_goal_projection with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  t as (select (now() at time zone 'Asia/Kolkata')::date as d),
  s as (select * from v_goal_state),

  -- Unposted means the money has not left, whether or not the due date has passed. An
  -- overdue commitment is still money you are going to spend, so it counts here.
  plan_out as (
    select coalesce(sum(p.amount_minor), 0) as minor, count(*)::int as n
    from planned_transactions p, g
    where not p.posted and p.direction = 'debit'
      and p.expected_on <= g.target_date
  ),

  -- Monthly steps from next_due, which is exactly how post_due_commitments() advances
  -- it -- including Postgres's own end-of-month clamping. Anything past the horizon was
  -- never in the baseline and is not counted.
  rec_out as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date, interval '1 month') occ
    where r.is_active and r.direction = 'debit'
  ),

  -- Inflows never auto-post [0003], so next_due on a credit rule never advances and is
  -- a fixed anchor rather than a cursor. Occurrences are therefore filtered by whether
  -- a credit in that category already landed in that calendar month, which also absorbs
  -- a stipend arriving a few days early or late.
  rec_in as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date, interval '1 month') occ
    where r.is_active and r.direction = 'credit'
      and not exists (
        select 1 from transactions x
        where x.direction = 'credit'
          and x.category_id = r.category_id
          and date_trunc('month', x.occurred_at at time zone 'Asia/Kolkata')
              = date_trunc('month', occ))
  ),

  cash as (select coalesce(sum(balance_minor), 0) as minor from v_account_balance),
  held as (select coalesce(assets_minor, 0) as minor from v_net_worth),

  -- Discretionary actually spent since the goal opened, and what the pool was to begin
  -- with. pool_total is the baseline stretched over the whole horizon, which is the
  -- figure the target was derived from.
  spent as (
    select coalesce(sum(case when tx.direction = 'debit' then tx.my_share_minor
                             else -tx.my_share_minor end), 0) as minor,
           count(*)::int as n
    from transactions tx, g, t
    where not tx.is_transfer
      and tx.recurring_rule_id is null
      and tx.planned_transaction_id is null
      -- Capped at today, not at target_date. A future-dated discretionary row is money
      -- that has not left yet, so counting it as spent would report a pool smaller than
      -- the one you can still draw on -- and would inflate avg_daily_spend_minor, which
      -- divides by days already elapsed. Same rule v_account_balance applies [FIX-6].
      and (tx.occurred_at at time zone 'Asia/Kolkata')::date
          between g.start_date and least(t.d, g.target_date)
  ),

  base as (
    select g.target_minor, g.target_date, g.start_date, g.baseline_weekly_minor,
           (g.target_date - g.start_date + 1)                      as horizon_days,
           least(t.d - g.start_date + 1, g.target_date - g.start_date + 1)
                                                                   as elapsed_days,
           s.remaining_days, s.cumulative_drift_minor, s.elapsed_weeks,
           s.spent_this_week_minor,
           (g.target_date - t.d)                                   as days_to_target,
           plan_out.minor + rec_out.minor                          as committed_remaining_minor,
           plan_out.n + rec_out.n                                  as committed_remaining_count,
           rec_in.minor                                            as income_remaining_minor,
           rec_in.n                                                as income_remaining_count,
           cash.minor                                              as cash_minor,
           held.minor                                              as splitwise_minor,
           spent.minor                                             as discretionary_spent_minor,
           spent.n                                                 as discretionary_txn_count,
           round(g.baseline_weekly_minor
                 * (g.target_date - g.start_date + 1) / 7.0)::bigint as pool_total_minor,
           round(g.baseline_weekly_minor * s.remaining_days / 7.0)::bigint
             - s.cumulative_drift_minor
             - s.spent_this_week_minor                             as discretionary_remaining_minor
    from g, t, s, plan_out, rec_out, rec_in, cash, held, spent
  )
  select b.*,
         round(b.baseline_weekly_minor / 7.0)::bigint             as baseline_daily_minor,
         (b.pool_total_minor - b.discretionary_spent_minor)       as pool_left_minor,
         case when b.elapsed_days > 0
              then round(b.discretionary_spent_minor::numeric / b.elapsed_days)::bigint
         end                                                      as avg_daily_spend_minor,
         (b.cash_minor + b.splitwise_minor
            + b.income_remaining_minor
            - b.committed_remaining_minor
            - b.discretionary_remaining_minor)                    as projected_landing_minor,
         (b.cash_minor + b.splitwise_minor
            + b.income_remaining_minor
            - b.committed_remaining_minor
            - b.discretionary_remaining_minor
            - b.target_minor)                                     as surplus_minor
  from base b;
