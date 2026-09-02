-- goal_changes stops being a write-only audit log.
--
-- CLAUDE.md states the invariant in prose: "The baseline is frozen between
-- logged goal_changes rows, not for the life of the goal." Nothing enforced
-- it. v_goal_drift and v_goal_projection both read goals.baseline_weekly_minor
-- -- the single LIVE value -- for every week and every day in the horizon,
-- elapsed or not. goal_changes has old/new baseline columns and an
-- effective_at [FIX-3], logged faithfully by applyCommittedChange() and both
-- change-*.sql scripts, and nothing ever read them back.
--
-- Observed live: cancelling Netflix raised the weekly baseline by about 50.00
-- through the normal, correct path (api.ts, same arithmetic
-- change-committed.sql does by hand). Cumulative drift for weeks that had
-- ALREADY CLOSED moved with it -- "ahead of plan" on Insights went from
-- 353.xx to 403.xx with zero new transactions logged. Every closed week's
-- prorated_baseline_minor was silently recomputed against a baseline that did
-- not exist yet when that week happened.
--
-- v_goal_projection.pool_total_minor has the same disease in a purer form:
-- baseline_weekly_minor multiplied by the WHOLE horizon, elapsed days
-- included, with no weekly wrapper at all. 100% of any baseline change
-- bleeds across every already-elapsed day, not the partial bleed drift's
-- rounding gave it. Not currently on any screen [see CLAUDE.md, "The landing
-- projection"], but fetchProjection() reads it every load and it was
-- asserted nowhere.
--
-- v_goal_projection's rec_out/rec_in also stepped generate_series by a flat
-- interval '1 month' regardless of a rule's own cadence column ('monthly' /
-- 'weekly' / 'yearly'). Harmless today -- every live recurring_rules row is
-- monthly -- but the client's own countRemainingOccurrences() [api.ts] and
-- fetchIncomeRules() already step by the real cadence, so the database and
-- the client would silently disagree the moment a weekly or yearly
-- commitment is ever added. Fixed alongside the history replay since it
-- touches the same CTEs.

-- ── the replay ────────────────────────────────────────────────────────────
--
-- One row per day-collapsed baseline change, turned into contiguous periods.
-- Same-day changes compose: only the last one that day is a period boundary,
-- because the intermediate value was never in force for a whole day. A
-- change is only a boundary if it landed strictly after start_date --
-- one logged on the goal's own opening day is already inside the seed
-- period, and treating it as a second period of zero-or-negative length
-- would need extra guarding for a case this schema has never produced.
create or replace view v_goal_baseline_history with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  changes as (
    select distinct on ((gc.effective_at at time zone 'Asia/Kolkata')::date)
           (gc.effective_at at time zone 'Asia/Kolkata')::date as period_start,
           gc.old_baseline_weekly_minor, gc.new_baseline_weekly_minor
    from goal_changes gc, g
    where gc.goal_id = g.id
      and gc.applied
      and gc.old_baseline_weekly_minor is not null
      and gc.new_baseline_weekly_minor is not null
      and (gc.effective_at at time zone 'Asia/Kolkata')::date > g.start_date
    order by (gc.effective_at at time zone 'Asia/Kolkata')::date, gc.effective_at desc
  ),
  first_change as (
    select old_baseline_weekly_minor from changes order by period_start limit 1
  ),
  periods as (
    -- Seed: whatever was in force at start_date. If any change exists, that
    -- is the earliest change's OLD value -- goals.baseline_weekly_minor by
    -- then is the CURRENT value, post every change, not the opening one.
    -- If no change has ever been logged, the live value is the whole
    -- history, because it never moved.
    select g.start_date as period_start,
           coalesce((select old_baseline_weekly_minor from first_change),
                    g.baseline_weekly_minor) as baseline_weekly_minor
    from g
    union all
    select period_start, new_baseline_weekly_minor from changes
  )
  select period_start,
         coalesce(lead(period_start) over (order by period_start) - 1, 'infinity'::date)
           as period_end,
         baseline_weekly_minor
  from periods;

comment on view v_goal_baseline_history is
  'Baseline history reconstructed from goal_changes, one contiguous period per '
  'value. The only place goals.baseline_weekly_minor -- the live value -- should '
  'be read for anything spanning more than the current instant; v_goal_drift and '
  'v_goal_projection both join this instead [0024].';

grant select on v_goal_baseline_history to anon, authenticated, service_role;

-- ── v_goal_drift: prorate each week against what was actually in force ─────
--
-- Same shape as before -- one row per goal week, eff_from/eff_to clipped to
-- the horizon -- except prorated_baseline_minor is now a day-weighted sum
-- over every history period overlapping the week, rounded once at the end,
-- rather than one flat multiply against the live value. A week that closed
-- entirely before any goal_changes row is unaffected by this migration: it
-- has exactly one overlapping period, and the sum degenerates to the old
-- formula.
create or replace view v_goal_drift with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  bounds as (
    select w.week_start, w.spend_minor, w.txn_count,
           greatest(w.week_start, g.start_date)   as eff_from,
           least(w.week_start + 6, g.target_date) as eff_to,
           -- [FIX-10] A week counts toward drift only once it has fully elapsed in IST.
           (w.week_start + 6) < (now() at time zone 'Asia/Kolkata')::date as is_elapsed
    from v_discretionary_weekly w cross join g
  ),
  prorated as (
    select b.week_start, b.spend_minor, b.txn_count, b.is_elapsed,
           b.eff_from, b.eff_to,
           round(coalesce(sum(
             bh.baseline_weekly_minor::numeric
             * (least(b.eff_to, bh.period_end) - greatest(b.eff_from, bh.period_start) + 1)
           ), 0) / 7.0)::bigint as prorated_baseline_minor
    from bounds b
    left join v_goal_baseline_history bh
      on bh.period_start <= b.eff_to and bh.period_end >= b.eff_from
    group by b.week_start, b.spend_minor, b.txn_count, b.is_elapsed, b.eff_from, b.eff_to
  )
  select week_start, spend_minor, txn_count, is_elapsed,
         (eff_to - eff_from + 1) as days_in_week,
         prorated_baseline_minor,
         spend_minor - prorated_baseline_minor as week_delta_minor,
         sum(case when is_elapsed then spend_minor - prorated_baseline_minor
             else 0 end) over (order by week_start)                as cumulative_drift_minor
  from prorated;

-- v_goal_state is untouched: it reads cumulative_drift_minor from
-- v_goal_drift and never joins goals.baseline_weekly_minor for anything but
-- the CURRENT week's live figure, which is correct as-is [see
-- change-committed.sql: "the current week's allowance moves immediately...
-- the money stops being available the moment the commitment changes"].

-- ── v_goal_projection: pool_total replays history; occurrences use cadence ─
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
  -- [0024] Step by the rule's OWN cadence rather than a flat interval '1
  -- month'. A weekly rule was undercounted about 4x and a yearly rule
  -- overcounted about 12x; no live rule is anything but monthly, so this was
  -- invisible until a weekly or yearly commitment is actually added.
  rec_out as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date,
           case r.cadence
             when 'weekly' then interval '7 days'
             when 'yearly' then interval '1 year'
             else                 interval '1 month'
           end) occ
    where r.is_active and r.direction = 'debit'
      and (r.until is null or occ::date <= r.until)
  ),
  rec_in as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date,
           case r.cadence
             when 'weekly' then interval '7 days'
             when 'yearly' then interval '1 year'
             else                 interval '1 month'
           end) occ
    where r.is_active and r.direction = 'credit'
      and (r.until is null or occ::date <= r.until)
      and not exists (
        select 1 from transactions x
        where x.direction = 'credit'
          and x.recurring_rule_id = r.id
          -- Matched at the rule's own cadence granularity too -- a weekly
          -- income rule's occurrences collapse to one per month otherwise,
          -- which is the same bug as rec_out in the other direction.
          and date_trunc(
                case r.cadence when 'weekly' then 'week'
                                when 'yearly' then 'year'
                                else               'month' end,
                x.occurred_at at time zone 'Asia/Kolkata')
              = date_trunc(
                case r.cadence when 'weekly' then 'week'
                                when 'yearly' then 'year'
                                else               'month' end,
                occ))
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
  -- [0024] Was `baseline_weekly_minor * horizon_days / 7`, one flat multiply
  -- against the LIVE value across the whole horizon -- elapsed days
  -- included. Now the same day-weighted replay v_goal_drift uses, over the
  -- full start_date..target_date span instead of one week.
  pool_total as (
    select round(coalesce(sum(
             bh.baseline_weekly_minor::numeric
             * (least(g.target_date, bh.period_end)
                - greatest(g.start_date, bh.period_start) + 1)
           ), 0) / 7.0)::bigint as minor
    from g
    left join v_goal_baseline_history bh
      on bh.period_start <= g.target_date and bh.period_end >= g.start_date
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
           pool_total.minor                                        as pool_total_minor,
           round(g.baseline_weekly_minor * s.remaining_days / 7.0)::bigint
             - s.cumulative_drift_minor
             - s.spent_this_week_minor                             as discretionary_remaining_minor
    from g, t, s, plan_out, rec_out, rec_in, cash, held, spent, spent_before, pool_total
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
  'recurring_rule_id, not category [income-link-fix]. pool_total_minor replays '
  'baseline history via v_goal_baseline_history rather than multiplying the live '
  'value across the whole horizon, and rec_out/rec_in step by each rule''s own '
  'cadence rather than a flat month [0024].';

-- discretionary_remaining_minor is deliberately untouched here: the
-- baseline_weekly_minor * remaining_days / 7 term is already forward-only
-- (remaining_days is anchored to the current week's effective start), and
-- s.cumulative_drift_minor now arrives pre-fixed from v_goal_drift. Nothing
-- in this term ever multiplied the live baseline across elapsed history.
