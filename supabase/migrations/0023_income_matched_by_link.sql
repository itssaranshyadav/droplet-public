-- v_goal_projection's rec_in excluded a received income occurrence by matching
-- CATEGORY against the recurring rule's category. The only real write path for
-- income -- Credits -> "Money in" -- always logs under Misc regardless of what
-- the money is for, so the match could never fire: a stipend logged there
-- stayed "still to arrive" forever even after it landed in the bank.
--
-- Observed live: the August stipend was logged (credit, Misc, 1,48,500.00) and
-- income_remaining still read 4 occurrences / 2,97,000.00, unchanged. Surplus
-- read 92,774.20 -- once fixed and the row relinked, it dropped to 18,524.20,
-- almost exactly the ~36,954.00 reserve the docs describe, which is the
-- evidence this was the right fix rather than a coincidence.
--
-- Fixed the way committed spend already links itself: recurring_rule_id. A
-- credit that fulfils a specific rule's occurrence should say so directly
-- [income-link-fix] rather than being inferred from a category the logging UI
-- never preserves. Requires [0022] -- the app could not write this link at
-- all until that guard was narrowed.

create or replace view v_goal_projection with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  t as (select (now() at time zone 'Asia/Kolkata')::date as d),
  s as (select * from v_goal_state),
  plan_out as (
    select coalesce(sum(p.amount_minor), 0) as minor, count(*)::int as n
    from planned_transactions p, g
    where not p.posted and p.direction = 'debit'
      and p.expected_on <= g.target_date
  ),
  rec_out as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date, interval '1 month') occ
    where r.is_active and r.direction = 'debit'
      and (r.until is null or occ::date <= r.until)
  ),
  rec_in as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date, interval '1 month') occ
    where r.is_active and r.direction = 'credit'
      and (r.until is null or occ::date <= r.until)
      and not exists (
        select 1 from transactions x
        where x.direction = 'credit'
          and x.recurring_rule_id = r.id
          and date_trunc('month', x.occurred_at at time zone 'Asia/Kolkata')
              = date_trunc('month', occ))
  ),
  cash as (select coalesce(sum(balance_minor), 0) as minor from v_account_balance),
  held as (select coalesce(assets_minor, 0) as minor from v_net_worth),
  spent as (
    select coalesce(sum(d.signed_minor), 0) as minor, count(*)::int as n
    from v_discretionary_txn d
  ),
  spent_before as (
    select coalesce(sum(d.signed_minor), 0) as minor
    from v_discretionary_txn d, t where d.ist_date < t.d
  ),
  base as (
    select g.target_minor, g.target_date, g.start_date, g.baseline_weekly_minor,
           (g.target_date - g.start_date + 1)                      as horizon_days,
           least(t.d - g.start_date + 1, g.target_date - g.start_date + 1)
                                                                   as elapsed_days,
           greatest(least(t.d, g.target_date + 1) - g.start_date, 0) as completed_days,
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
           spent_before.minor                                      as spent_before_today_minor,
           round(g.baseline_weekly_minor
                 * (g.target_date - g.start_date + 1) / 7.0)::bigint as pool_total_minor,
           round(g.baseline_weekly_minor * s.remaining_days / 7.0)::bigint
             - s.cumulative_drift_minor
             - s.spent_this_week_minor                             as discretionary_remaining_minor
    from g, t, s, plan_out, rec_out, rec_in, cash, held, spent, spent_before
  )
  select b.*,
         round(b.baseline_weekly_minor / 7.0)::bigint             as baseline_daily_minor,
         (b.pool_total_minor - b.discretionary_spent_minor)       as pool_left_minor,
         case when b.completed_days > 0
              then round(b.spent_before_today_minor::numeric / b.completed_days)::bigint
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

comment on view v_goal_projection is
  'What is still to post, still to arrive, or still to spend before the target '
  'date, joined to the allowance identity. Received income is matched by '
  'recurring_rule_id, not category -- Money in always logs under Misc [income-link-fix].';

-- One-off data correction, recorded here so the repo says what was done to
-- production rather than only the database knowing. The August stipend
-- (295658f5-ed72-4fb6-bb9c-2408a2528c38, 1,48,500.00, credit, Misc, logged
-- 2026-08-30) was written before this link existed and needed relinking by
-- hand once it did. Scoped by id, value and category so a replay against any
-- other database is a no-op.
update transactions t
   set recurring_rule_id = (select id from recurring_rules where name = 'Stipend')
  from categories c
 where t.category_id = c.id
   and t.id = '295658f5-ed72-4fb6-bb9c-2408a2528c38'
   and c.name = 'Misc'
   and t.direction = 'credit'
   and t.amount_minor = 14850000
   and t.recurring_rule_id is null;
