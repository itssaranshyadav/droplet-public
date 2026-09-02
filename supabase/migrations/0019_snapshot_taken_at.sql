-- The Splitwise anchor becomes an instant, not a day.
--
-- asset_snapshots.as_of is a date, and v_splitwise_position counts rows whose IST date
-- is strictly AFTER it. So the moment you confirm a reading, every row logged for the
-- rest of that day is invisible to the derived position: it is neither inside the
-- confirmed figure (which was measured before those rows existed) nor after the anchor.
-- The check silently stops working until midnight.
--
-- Observed on the live ledger. A 1,048.00 bill with a 264.00 share was logged on 30 Aug
-- while the anchor still read 29 Aug; the position moved, the screen flagged the gap,
-- and the reading was confirmed -- which re-anchored to 30 Aug. A 466.00 row logged
-- afterwards, the same day, moved nothing at all.
--
-- This is [FIX-1] in the one table that never got it. accounts.opening_balance_as_of was
-- made timestamptz in 0001 for exactly this reason: a date anchor cannot separate
-- "before the reading today" from "after the reading today", and reconciling in the
-- evening re-counted everything logged since the morning. Here the error runs the other
-- way -- rows are dropped rather than double-counted -- but the cause is the same column
-- type and the same missing time.
--
-- as_of stays, and stays the primary key. It is what makes a second reading on one day
-- correct the first rather than accumulate, which is deliberate [see saveSplitwise], and
-- it is what v_net_worth reports as the staleness of the figure. taken_at is added
-- beside it as the instant the reading was actually taken.

alter table asset_snapshots add column taken_at timestamptz;

-- Existing rows are backfilled to the END of their IST day, which reproduces the old
-- filter exactly: "strictly after this date" and "after 00:00 IST the following day" are
-- the same cut. Nothing that was previously counted starts being counted twice, and
-- nothing previously excluded appears -- the backfill is behaviour-preserving on
-- purpose, because we do not know what time those readings were taken and guessing
-- earlier would silently re-admit rows into a figure someone already confirmed.
update asset_snapshots
   set taken_at = ((as_of + 1)::timestamp at time zone 'Asia/Kolkata')
 where taken_at is null;

alter table asset_snapshots
  alter column taken_at set not null,
  alter column taken_at set default now();

comment on column asset_snapshots.taken_at is
  'The instant the reading was taken. v_splitwise_position counts transactions after '
  'this, not after as_of -- a date anchor cannot tell a row logged before the reading '
  'from one logged after it on the same day [0019].';

-- Same view, one line different: the anchor is compared as a timestamp against
-- occurred_at directly, with no IST cast on either side. Casting would put the boundary
-- back on a day and reintroduce the bug. This is the idiom v_reconciliation already uses
-- [0018], and for the same reason.
create or replace view v_splitwise_position with (security_invoker = true) as
  with anchor as (
    select s.as_of, s.taken_at, s.value_minor
    from asset_snapshots s
    join assets a on a.id = s.asset_id
    where a.name = 'Splitwise'
    order by s.as_of desc, s.taken_at desc
    limit 1
  ),
  moves as (
    select case
             when not t.affects_balance  then -t.amount_minor
             when t.direction = 'credit' then
               case when t.settles_split then -t.amount_minor else 0 end
             else t.amount_minor - t.my_share_minor
           end as delta
    from transactions t
    cross join anchor
    where t.occurred_at > anchor.taken_at
      and not t.is_transfer
      and t.recurring_rule_id      is null
      and t.planned_transaction_id is null
  )
  select anchor.as_of                                             as confirmed_on,
         anchor.value_minor                                       as confirmed_minor,
         coalesce((select sum(delta) from moves), 0)::bigint       as since_minor,
         (anchor.value_minor
           + coalesce((select sum(delta) from moves), 0))::bigint  as expected_minor,
         (select count(*) from moves where delta <> 0)::int        as moves_since
  from anchor;

-- Backdating still behaves. A row dated before the anchor instant is inside the figure
-- you confirmed and is excluded, which is what stops the double-count that writing a
-- snapshot per log would have caused. What changes is only that "before" is now measured
-- to the second rather than to the day.

-- One-off correction to the live anchor, recorded here so the repo says what was done
-- to production rather than only the database knowing.
--
-- The backfill above is behaviour-preserving, which for the CURRENT anchor preserves
-- exactly the fault this migration exists to remove: the 30 Aug reading was pushed to
-- the end of its IST day, so nothing logged on 30 Aug could ever count. The instant it
-- was really taken is in the access logs -- 2026-08-29 23:02:10.998+00, which is 04:32
-- IST on the 30th -- and the 1,048.00 row that prompted it is timestamped 20:19 UTC the
-- evening before, so it stays inside the confirmed figure where it belongs.
--
-- Scoped by value as well as by date so a replay against any other database is a no-op
-- rather than a silent edit of somebody else's row.
update asset_snapshots s
   set taken_at = timestamptz '2026-08-29 23:02:10.998+00'
  from assets a
 where a.id = s.asset_id
   and a.name = 'Splitwise'
   and s.as_of = date '2026-08-30'
   and s.value_minor = 428109
   and s.taken_at = ((s.as_of + 1)::timestamp at time zone 'Asia/Kolkata');
