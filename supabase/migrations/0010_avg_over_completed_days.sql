-- "Per day so far" was averaging over a day that has not finished.
--
-- avg_daily_spend_minor divided spend-to-date by elapsed_days, and elapsed_days counts
-- today: on day 4 of the goal, three finished days of spending were divided by four.
-- Both ends were wrong in the same direction, so the figure read low and kept reading
-- low all day, drifting up as the day filled in and resetting every midnight. Against a
-- 632.67 daily baseline it made the pace look better than it was -- at 08:00 it would
-- have reported roughly an eighth of the truth.
--
-- Measured on the live ledger the day this was found: 1,447.90 spent over 25-27 Aug,
-- nothing yet on the 28th. Reported 723.96 (1,447.90 / 4). Correct is 965.26
-- (1,447.90 / 3).
--
-- Now both ends exclude today:
--
--   completed_days            whole days from start_date through yesterday
--   spent_before_today_minor  discretionary spend on those days only
--
-- On day one there are no completed days, so the average is null and the tile shows a
-- dash rather than dividing by zero or claiming a rate from a few hours.
--
-- elapsed_days keeps counting today, because it is a position not a rate: "day 4 of
-- 117" is correct on the fourth day. Only the average changes.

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
  -- Strictly before today. v_discretionary_txn is already clipped to the horizon, so
  -- this needs no upper bound of its own.
  spent_before as (
    select coalesce(sum(d.signed_minor), 0) as minor
    from v_discretionary_txn d, t where d.ist_date < t.d
  ),
  base as (
    select g.target_minor, g.target_date, g.start_date, g.baseline_weekly_minor,
           (g.target_date - g.start_date + 1)                      as horizon_days,
           least(t.d - g.start_date + 1, g.target_date - g.start_date + 1)
                                                                   as elapsed_days,
           -- Whole days behind us. least() stops it running past the horizon once the
           -- target date is history; greatest() keeps it at zero before the goal opens.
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
