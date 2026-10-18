-- Change the amount of a committed item, and move the baseline with it.
--
-- Editing planned_transactions alone is WRONG and fails silently. Committed spend
-- carries a link column, so it never touches drift and never touches the weekly
-- allowance -- that is the whole point of [invariant 4]. Change the amount without
-- moving the baseline and the extra money still leaves the bank while the allowance
-- knows nothing about it: you keep spending at the old rate and land short of the
-- target by exactly the change, with nothing on any screen having warned you.
--
-- So both move together, in one transaction, with a goal_changes row recording why.
-- [FIX-3] added the old/new baseline columns for exactly this event.
--
-- Set the three knobs, run inside a transaction, read the output, then commit.
--   npx supabase db query --linked -f scripts/change-committed.sql
--
-- The baseline is adjusted from its CURRENT value rather than recomputed from the
-- original pool, so repeated changes compose instead of each one silently undoing
-- the last.
--
-- Note the current week's allowance moves immediately, not next Monday: the identity
-- reads the live baseline. That is correct -- the money stops being available the
-- moment the commitment changes.
--
-- ── Posted occurrences ──────────────────────────────────────────────────────
-- This script used to skip anything already posted, on the reasoning that a posted
-- occurrence is history. That reasoning is wrong, and wrong in the one direction this
-- file exists to prevent.
--
-- Posting does not mean the amount was right. It means the money has already gone. And
-- nothing else in the system will ever notice: committed spend is excluded from drift
-- by [invariant 4], and balance is not an input to the allowance identity at all, so a
-- committed item that posts 300.00 over its planned amount is invisible to every screen.
-- The baseline is the only channel through which the allowance can learn about it. A
-- posted occurrence therefore belongs in the delta exactly like an unposted one.
--
-- So posted rows are included, and their linked transactions are corrected too --
-- otherwise the ledger keeps asserting a debit that never happened at that size, and
-- v_account_balance stays wrong by the difference. my_share_minor moves with
-- amount_minor: these are committed items, where the two are equal by construction.

begin;

create temp table param on commit drop as
select null::text   as name_like,
       null::bigint as new_amount_minor,   -- Set a positive per-occurrence amount in paise.
       null::date   as effective_from;     -- Set the earliest occurrence to change.

do $$
begin
  if exists (select 1 from param
             where nullif(btrim(name_like), '') is null
                or new_amount_minor is null or new_amount_minor <= 0
                or effective_from is null) then
    raise exception 'Set name_like, a positive new_amount_minor in paise, and effective_from at the top of this script';
  end if;
end $$;

create temp table g on commit drop as select * from goals where is_primary;

-- Occurrences to change: everything from effective_from up to the horizon, posted or
-- not. Anything past target_date was never in the baseline, so changing it must not
-- move the baseline either -- and is therefore left alone here entirely.
create temp table target_rows on commit drop as
select p.id, p.posted, p.amount_minor as old_amount
from planned_transactions p, param, g
where p.name like param.name_like
  and p.expected_on >= param.effective_from
  and p.expected_on <= g.target_date;

-- Capture the delta BEFORE updating.
-- n_ledger counts occurrences that actually have a row on the ledger, not ones whose
-- posted flag is set. The flag is bookkeeping; the transaction is the thing carrying the
-- wrong number. Keying off the link means a mismatch between the two cannot leave a
-- stale debit behind.
create temp table delta on commit drop as
select count(*)                                                          as n,
       count(*) filter (where exists (
         select 1 from transactions t where t.planned_transaction_id = r.id))
                                                                         as n_ledger,
       count(*) * (select new_amount_minor from param)
         - coalesce(sum(old_amount), 0)                                  as change_minor
from target_rows r;

update planned_transactions p
set amount_minor = (select new_amount_minor from param)
from target_rows r
where p.id = r.id;

-- Any occurrence already on the ledger carries the old figure there too. Matched by the
-- link column, so this is a no-op for occurrences that have not posted.
update transactions t
set amount_minor   = (select new_amount_minor from param),
    my_share_minor = (select new_amount_minor from param)
from target_rows r
where t.planned_transaction_id = r.id;

with calc as (
  select g.id, g.target_minor, g.target_date,
         g.baseline_weekly_minor as old_b,
         -- Spread across the days the allowance can still reach, then expressed
         -- weekly. Not the full horizon: spreading a shortfall over days already
         -- lived recovers only the surviving fraction of it. The two are equal only
         -- inside the first week. Same definition v_goal_state uses for remaining_days.
         g.baseline_weekly_minor
           - round(d.change_minor::numeric
                   / (g.target_date
                      - greatest(date_trunc('week',
                            (now() at time zone 'Asia/Kolkata')::date)::date,
                          g.start_date) + 1) * 7)::bigint               as new_b,
         d.change_minor, d.n, d.n_ledger
  from g, delta d
),
logged as (
  insert into goal_changes (goal_id, old_target_minor, new_target_minor,
                            old_target_date, new_target_date,
                            old_baseline_weekly_minor, new_baseline_weekly_minor,
                            reason, effective_at, applied)
  select c.id, c.target_minor, c.target_minor, c.target_date, c.target_date,
         c.old_b, c.new_b,
         (select name_like from param) || ' set to '
           || ((select new_amount_minor from param) / 100.0)::numeric(12,2)
           || ' across ' || c.n || ' occurrence(s), ' || c.n_ledger
           || ' already on the ledger and corrected there; committed spend moves by '
           || (c.change_minor / 100.0)::numeric(12,2),
         now(), true
  -- Re-running with the amount already in place must not leave an audit row saying
  -- nothing changed. goal_changes is the only record of baseline movement; padding it
  -- with no-ops is how a real change gets missed later.
  from calc c where c.change_minor <> 0 returning 1
)
update goals set baseline_weekly_minor = calc.new_b
from calc where goals.id = calc.id;

select (select n from delta)                                     as rows_changed,
       (select n_ledger from delta)                              as ledger_rows_corrected,
       ((select change_minor from delta) / 100.0)::numeric(12,2) as committed_change,
       (baseline_weekly_minor / 100.0)::numeric(12,2)            as new_baseline,
       ((select allowance_this_week_minor from v_goal_state) / 100.0)::numeric(12,2)
                                                                 as allowance_now
from goals where is_primary;

-- Read the output first. Swap to COMMIT only when the numbers are what you expect.
rollback;
