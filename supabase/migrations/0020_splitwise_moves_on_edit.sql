-- Correcting a transaction after confirming Splitwise did not move the position.
--
-- v_splitwise_position only counted a row if it was DATED after the anchor [0019].
-- Editing amount_minor or my_share_minor on an existing row after that never moved
-- it, because occurred_at does not change on an edit and the row stayed on
-- whichever side of the anchor it started on. Correcting a mis-typed split after
-- confirming a reading left the position wrong until the next confirm -- which is
-- backwards: a correction is new information the confirmed reading did not have,
-- and should count the moment it is made, not the date the row happens to be
-- dated on.
--
-- created_at has existed since 0001, is set once at insert, and nothing ever
-- touches it again; updated_at moves on every UPDATE [trg_touch_updated_at]. A row
-- where the two still match has never been edited, so this changes nothing for it
-- -- a freshly logged backdated row still behaves exactly as [0019] describes, and
-- stays excluded when it is dated on or before the anchor. A row where they differ
-- has been corrected, and now counts if that correction landed after the anchor,
-- regardless of how old occurred_at is.
--
-- trg_touch_updated_at wrote `now()`, the transaction's start time, not the instant
-- the statement actually ran. Inside one long transaction -- exactly the shape the
-- migration test harness uses, and not impossible from a client that opens one
-- explicitly -- an insert and a later correction in the same transaction would
-- stamp identical timestamps, and the edit this view exists to catch would vanish
-- again. clock_timestamp() reads the wall clock at the moment the trigger fires,
-- transaction or no.

create or replace function trg_touch_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at := clock_timestamp(); return new; end $$;
alter function trg_touch_updated_at() set search_path = public;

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
    where (t.occurred_at > anchor.taken_at
           or (t.updated_at > anchor.taken_at and t.updated_at <> t.created_at))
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

comment on view v_splitwise_position is
  'Confirmed Splitwise reading plus the movement implied by every shared transaction '
  'logged, or corrected, since. An edit counts the moment it is made, not the date '
  'the row is dated on [0020].';
