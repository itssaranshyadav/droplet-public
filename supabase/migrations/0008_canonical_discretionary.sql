-- One definition of "discretionary spend", because three copies had already drifted.
--
-- The predicate that decides whether a transaction consumes the weekly allowance was
-- written out longhand in three places: v_discretionary_weekly, v_discretionary_monthly
-- and v_goal_projection. An adversarial pass found all three disagreeing on the same
-- rows:
--
--   * A refund of a COMMITTED item (the cancelled flight) injected -20,000.00 of
--     phantom underspend into v_discretionary_monthly. [FIX-9] added the
--     refund-parent check to the weekly view only -- the same shape of miss as
--     [FIX-5], where the IST cast also landed in the weekly view alone.
--
--   * The same refund injected -20,000.00 into v_goal_projection, which had no
--     refund-parent check at all.
--
--   * A Splitwise settlement credit -- a discretionary credit that is NOT a refund --
--     took 800.00 off v_goal_projection's spend. Per the Splitwise decision in
--     CLAUDE.md a settlement is a position change, not a refund, and must not reduce
--     spend. The weekly and monthly views both got this right; the projection did not.
--
-- Each was a fresh transcription of the same rule, so each was a fresh chance to get it
-- wrong. v_discretionary_txn is now that rule, once. Everything downstream selects from
-- it instead of restating it.
--
-- Scope note: this view is clipped to the goal horizon [FIX-8], so it suits the weekly
-- view and the projection, which are both goal-scoped. v_discretionary_monthly is NOT
-- goal-scoped -- it buckets by calendar month across all time -- so it keeps its own
-- FROM and gains only the missing refund-parent check. Rebasing it here would silently
-- narrow what it reports.

create view v_discretionary_txn with (security_invoker = true) as
  select t.id,
         t.occurred_at,
         (t.occurred_at at time zone 'Asia/Kolkata')::date                  as ist_date,
         date_trunc('week', t.occurred_at at time zone 'Asia/Kolkata')::date as week_start,
         t.category_id,
         -- Signed, so a qualifying refund nets against the spend it reverses.
         case when t.direction = 'debit' then  t.my_share_minor
              else                            -t.my_share_minor
         end                                                                as signed_minor
  from transactions t
  cross join (select * from goals where is_primary limit 1) g
  -- [FIX-8] Baseline is prorated at the boundary weeks; spend must be clipped to the
  -- same horizon or money spent before the goal opened is charged against it twice.
  where (t.occurred_at at time zone 'Asia/Kolkata')::date
          between g.start_date and g.target_date
    -- [invariant 6] Transfers move money, they do not spend it.
    and not t.is_transfer
    -- [invariant 2] Commitment is the link columns, never the category.
    and t.recurring_rule_id      is null
    and t.planned_transaction_id is null
    and (t.direction = 'debit' or (
         -- [FIX-9] A credit nets against spend only if it is a refund AND its parent
         -- was itself discretionary. A settlement credit carries no refund_of and is
         -- excluded here, which is what keeps the Splitwise position out of drift.
         t.refund_of is not null and exists (
           select 1 from transactions p
           where p.id = t.refund_of
             and p.recurring_rule_id is null
             and p.planned_transaction_id is null)));

-- Unchanged output, one fewer copy of the rule. Still left-joined against v_goal_weeks
-- so every week in the horizon returns a row, including the ones with no spend.
create or replace view v_discretionary_weekly with (security_invoker = true) as
  select w.week_start,
         coalesce(sum(d.signed_minor), 0) as spend_minor,
         count(d.id)                      as txn_count
  from v_goal_weeks w
  left join v_discretionary_txn d on d.week_start = w.week_start
  group by w.week_start;

-- Scope deliberately untouched: no horizon clip, no now() clip. The only change is the
-- refund-parent check, which is the defect.
create or replace view v_discretionary_monthly with (security_invoker = true) as
  select date_trunc('month', t.occurred_at at time zone 'Asia/Kolkata')::date as month,
         sum(case when t.direction = 'debit' then t.my_share_minor
                  else                           -t.my_share_minor end)       as spend_minor
  from transactions t
  where not t.is_transfer
    and t.recurring_rule_id      is null
    and t.planned_transaction_id is null
    and (t.direction = 'debit' or (
         t.refund_of is not null and exists (
           select 1 from transactions p
           where p.id = t.refund_of
             and p.recurring_rule_id is null
             and p.planned_transaction_id is null)))
  group by 1;

-- v_goal_projection: spend now comes from the canonical view instead of a fourth
-- transcription of the rule. Two consequences worth stating.
--
-- 1. The cap at today is GONE. 0007 capped discretionary spend at today, reasoning by
--    analogy with [FIX-6]. 0005 had already rejected that analogy for the weekly view
--    and given the reason: v_account_balance answers "how much is in the account now",
--    where a row dated tomorrow has not left; the allowance answers "how much of this
--    week's budget is consumed", where an expense dated Friday is charged on Wednesday
--    because that is the conservative direction. The projection is a goal-scoped
--    budget figure, so it follows the allowance, not the balance. Capping it made
--    "Pool used" disagree with "left this week" for the same rows.
--
-- 2. avg_daily_spend_minor keeps a to-date figure, because it divides by days already
--    elapsed and pairing that with spend dated into the future would report a rate
--    nobody ran at. It is a separate named column, spent_to_date_minor, derived from
--    the same view by one extra date predicate rather than a second copy of the rule.
--
-- Cross-check, restated honestly. pool_left_minor and discretionary_remaining_minor
-- reach the remaining pool from opposite directions and agree while all spend sits in
-- elapsed or current weeks -- to within about 8 paise, since each elapsed week rounds
-- its own prorated baseline. Spend logged into a FUTURE week separates them on purpose:
-- pool_left subtracts it, while the identity still hands out that week's full allowance
-- because drift counts elapsed weeks only [FIX-10]. Neither is wrong; they answer
-- different questions. The invariant worth asserting is the one in regression.sql --
-- that the projection's spend equals the weekly view's sum.

drop view if exists v_goal_projection;

create view v_goal_projection with (security_invoker = true) as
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
  ),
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
  spent as (
    select coalesce(sum(d.signed_minor), 0) as minor, count(*)::int as n
    from v_discretionary_txn d
  ),
  spent_td as (
    select coalesce(sum(d.signed_minor), 0) as minor
    from v_discretionary_txn d, t where d.ist_date <= t.d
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
           spent_td.minor                                          as spent_to_date_minor,
           round(g.baseline_weekly_minor
                 * (g.target_date - g.start_date + 1) / 7.0)::bigint as pool_total_minor,
           round(g.baseline_weekly_minor * s.remaining_days / 7.0)::bigint
             - s.cumulative_drift_minor
             - s.spent_this_week_minor                             as discretionary_remaining_minor
    from g, t, s, plan_out, rec_out, rec_in, cash, held, spent, spent_td
  )
  select b.*,
         round(b.baseline_weekly_minor / 7.0)::bigint             as baseline_daily_minor,
         (b.pool_total_minor - b.discretionary_spent_minor)       as pool_left_minor,
         case when b.elapsed_days > 0
              then round(b.spent_to_date_minor::numeric / b.elapsed_days)::bigint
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
