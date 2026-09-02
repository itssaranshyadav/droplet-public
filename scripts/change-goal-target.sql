-- Change the goal's target amount, and move the weekly baseline with it.
--
-- Editing goals.target_minor alone is not wrong the way editing planned_transactions
-- alone is wrong -- it is worse than that, it is inert. Nothing in the runtime derives
-- the baseline from the target; baseline_weekly_minor is a stored column frozen at goal
-- creation, and the allowance identity reads it directly. So a target edit on its own
-- changes one number on the Me screen and changes nothing you will ever do. You keep
-- spending at the old rate and land on the old target, with a new number printed above
-- it claiming otherwise.
--
-- The target and the baseline are the two ends of the same derivation (PRD 6A):
--
--   discretionary_pool = available - committed - target
--   baseline_weekly    = discretionary_pool / horizon_days * 7
--
-- Lowering the target by X frees exactly X into the pool. So both move together, in one
-- transaction, with a goal_changes row recording why. [FIX-3] added the old/new baseline
-- columns for exactly this event, and PRD 904 requires every post-launch revision to go
-- through goal_changes.
--
-- Set the two knobs, run it, read the output, then swap ROLLBACK for COMMIT.
--   npx supabase db query --linked -f scripts/change-goal-target.sql
--
-- The baseline is adjusted from its CURRENT value, not recomputed from the original
-- pool, so this composes with change-committed.sql instead of silently undoing it.
--
-- Divisor: the released money is spread over the days the allowance can still reach --
-- v_goal_state's remaining_days, counted from the current week's effective start. Not
-- the full horizon: mid-goal those differ, and spreading X over days that have already
-- been lived hands you only the surviving fraction of it. They are equal only while you
-- are still inside the first week. change-committed.sql divides the same way, so the two
-- scripts compose without one quietly correcting on a different horizon to the other.
--
-- The current week's allowance moves immediately, not next Monday: the identity reads
-- the live baseline. That is correct -- the money becomes available the moment the
-- commitment to save it is lifted.

begin;

create temp table param on commit drop as
select 14000000::bigint as new_target_minor,          -- <<< the new target, in paise
       ('Target lowered from 1,50,000 to 1,40,000; the 10,000 released is returned '
        || 'to discretionary spend rather than banked, so the baseline rises with it')
                        as reason;                     -- <<< mandatory, and it is read

create temp table calc on commit drop as
select g.id,
       g.target_minor                                     as old_target,
       (select new_target_minor from param)               as new_target,
       g.target_date,
       g.baseline_weekly_minor                            as old_b,
       -- Positive when the target is lowered: money returned to the pool. Negative when
       -- it is raised, which correctly drives the baseline down.
       g.target_minor - (select new_target_minor from param) as released,
       (g.target_date
          - greatest(date_trunc('week', (now() at time zone 'Asia/Kolkata')::date)::date,
                     g.start_date) + 1)                   as remaining_days
from goals g
where g.is_primary;

create temp table calc2 on commit drop as
select c.*,
       c.old_b + round(c.released::numeric / c.remaining_days * 7)::bigint as new_b
from calc c;

insert into goal_changes (goal_id, old_target_minor, new_target_minor,
                          old_target_date, new_target_date,
                          old_baseline_weekly_minor, new_baseline_weekly_minor,
                          reason, effective_at, applied)
select id, old_target, new_target, target_date, target_date, old_b, new_b,
       (select reason from param), now(), true
-- Re-running with the target already in place must not leave an audit row saying nothing
-- changed. goal_changes is the only record of baseline movement.
from calc2 where released <> 0;

update goals g
set target_minor          = c.new_target,
    baseline_weekly_minor = c.new_b
from calc2 c
where g.id = c.id;

-- Read every line. released_delivered is the sanity check that matters: the weekly rise
-- multiplied back out over the remaining horizon must reproduce the released amount, to
-- within the paise that rounding to a whole-paise weekly figure costs.
select (c.old_target / 100.0)::numeric(12,2)                       as old_target,
       (c.new_target / 100.0)::numeric(12,2)                       as new_target,
       (c.released   / 100.0)::numeric(12,2)                       as released,
       c.remaining_days,
       (c.old_b / 100.0)::numeric(12,2)                            as old_baseline,
       (c.new_b / 100.0)::numeric(12,2)                            as new_baseline,
       (round((c.new_b - c.old_b) * c.remaining_days / 7.0) / 100.0)::numeric(12,2)
                                                                   as released_delivered,
       (s.allowance_this_week_minor / 100.0)::numeric(12,2)        as allowance_now,
       ((s.allowance_this_week_minor - s.spent_this_week_minor) / 100.0)::numeric(12,2)
                                                                   as remaining_this_week
from calc2 c, v_goal_state s;

-- Swap to COMMIT only when the numbers are what you expect.
rollback;
