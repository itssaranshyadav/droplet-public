-- Fold an unplanned windfall (a gift, a bonus, a refund with no transaction to net
-- against -- anything that is not the stipend and not a Splitwise settlement) into the
-- weekly baseline, and log it in goal_changes. Target stays put.
--
-- "Money in for any other reason" already rises the bank balance and touches nothing
-- else -- see the "Money coming in" table in CLAUDE.md. Left alone, a windfall just
-- inflates the balance you land on past the target: money the goal never asked for,
-- sitting idle instead of being spendable. That is not a spending deviation, so drift
-- is the wrong channel for it [invariant 9] -- the allowance identity already treats
-- drift as something spend produces, and folding a windfall in there nets straight back
-- out (cash rises by the windfall, discretionary_remaining rises by the same amount in
-- the landing projection, so the projection would not move at all). It is a change to
-- the resource side of the pool, same shape as a stipend not arriving or a receivable
-- slipping -- both already-named goal_changes events -- so it goes through the same
-- derivation those do (PRD 6A):
--
--   discretionary_pool = available - committed - target
--   baseline_weekly    = discretionary_pool / horizon_days * 7
--
-- Raising available by X frees exactly X into the pool, same as change-goal-target.sql
-- lowering the target by X. Target does not move here -- only baseline does.
--
-- This is a manual, occasional script, not an automated trigger. A windfall is not
-- self-certifying from a transaction row: a ₹50 cashback should not move the baseline,
-- a ₹5,000 gift should, and only a person can tell those apart. Run it when a real one
-- lands; do not wire this to /ingest or the app.
--
-- Set the knobs, run it, read the output, then swap ROLLBACK for COMMIT.
--   npx supabase db query --linked -f scripts/change-goal-windfall.sql
--
-- The baseline is adjusted from its CURRENT value, not recomputed from the original
-- pool, so this composes with change-goal-target.sql and change-committed.sql instead
-- of silently undoing either. Divisor is v_goal_state's remaining_days, counted from
-- the current week's effective start -- same definition both of those scripts use, so
-- all three agree on how a rupee released today spreads over what is left.
--
-- The current week's allowance moves immediately, not next Monday: the identity reads
-- the live baseline.

begin;

create temp table param on commit drop as
select 0::bigint as windfall_minor,               -- <<< the extra money received, in paise
       ''::text  as reason;                        -- <<< mandatory, and it is read

create temp table calc on commit drop as
select g.id,
       g.target_minor,
       g.target_date,
       g.baseline_weekly_minor                            as old_b,
       (select windfall_minor from param)                 as windfall,
       (g.target_date
          - greatest(date_trunc('week', (now() at time zone 'Asia/Kolkata')::date)::date,
                     g.start_date) + 1)                   as remaining_days
from goals g
where g.is_primary;

create temp table calc2 on commit drop as
select c.*,
       c.old_b + round(c.windfall::numeric / c.remaining_days * 7)::bigint as new_b
from calc c;

insert into goal_changes (goal_id, old_target_minor, new_target_minor,
                          old_target_date, new_target_date,
                          old_baseline_weekly_minor, new_baseline_weekly_minor,
                          reason, effective_at, applied)
select id, target_minor, target_minor, target_date, target_date, old_b, new_b,
       (select reason from param), now(), true
-- Re-running with windfall_minor left at 0 must not leave an audit row saying nothing
-- changed. goal_changes is the only record of baseline movement.
from calc2 where windfall <> 0;

update goals g
set baseline_weekly_minor = c.new_b
from calc2 c
where g.id = c.id;

-- Read every line. windfall_delivered is the sanity check that matters: the weekly rise
-- multiplied back out over the remaining horizon must reproduce the windfall, to within
-- the paise that rounding to a whole-paise weekly figure costs.
select (c.windfall / 100.0)::numeric(12,2)                         as windfall,
       c.remaining_days,
       (c.old_b / 100.0)::numeric(12,2)                            as old_baseline,
       (c.new_b / 100.0)::numeric(12,2)                            as new_baseline,
       (round((c.new_b - c.old_b) * c.remaining_days / 7.0) / 100.0)::numeric(12,2)
                                                                   as windfall_delivered,
       (s.allowance_this_week_minor / 100.0)::numeric(12,2)        as allowance_now,
       ((s.allowance_this_week_minor - s.spent_this_week_minor) / 100.0)::numeric(12,2)
                                                                   as remaining_this_week
from calc2 c, v_goal_state s;

-- Swap to COMMIT only when the numbers are what you expect.
rollback;
