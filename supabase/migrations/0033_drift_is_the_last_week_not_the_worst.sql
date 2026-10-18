-- 0033: Use the sum of elapsed weekly deltas as cumulative drift so underspending reduces it.

create or replace view v_goal_state with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  today as (select (now() at time zone 'Asia/Kolkata')::date as d),
  cur as (
    select g.*, t.d,
           date_trunc('week', t.d)::date as week_start,
           greatest(date_trunc('week', t.d)::date, g.start_date) as eff_from,
           least(date_trunc('week', t.d)::date + 6, g.target_date) as eff_to
    from g cross join today t
  ),
  drift as (

    select coalesce(sum(week_delta_minor) filter (where is_elapsed), 0) as d_minor,
           count(*) filter (where is_elapsed) as elapsed_weeks
    from v_goal_drift
  ),
  spent as (

    select coalesce(max(w.spend_minor), 0) as s_minor
    from v_discretionary_weekly w, cur where w.week_start = cur.week_start
  )
  select cur.name, cur.target_minor, cur.target_date, cur.start_date,
         cur.baseline_weekly_minor, cur.week_start, cur.d as today,
         drift.elapsed_weeks,
         drift.d_minor                                 as cumulative_drift_minor,
         (cur.target_date - cur.eff_from + 1)          as remaining_days,
         (cur.eff_to - cur.eff_from + 1)               as days_in_week,
         greatest(cur.eff_to - cur.d + 1, 0)           as days_left_in_week,
         round(
           (cur.baseline_weekly_minor
             - drift.d_minor * 7.0 / nullif(cur.target_date - cur.eff_from + 1, 0))
           * (cur.eff_to - cur.eff_from + 1) / 7.0
         )::bigint                                     as allowance_this_week_minor,
         spent.s_minor                                 as spent_this_week_minor,
         (cur.target_date - cur.eff_from + 1) < 7      as is_final_week
  from cur, drift, spent;

comment on view v_goal_state is
  'The allowance identity, computed once [FIX-11]. cumulative_drift_minor is the sum '
  'of every ELAPSED week''s delta, which is the running total at the last elapsed week '
  '[0033] — it was max() of that running total, a high-water mark that could not fall '
  'and so could not let a quiet week raise the allowance, against invariant 8.';

grant select on v_goal_state to anon, authenticated, service_role;
