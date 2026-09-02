-- [0020] counted an edited row's whole CURRENT delta the moment the edit landed
-- after the anchor. Correct for a row that was never inside the confirmed figure --
-- but wrong for one that was: the 520/260 split already contributed 260 to the
-- reading you confirmed, and correcting it to 502/251 should move the position by
-- the CHANGE, -9, not add the new 251 on top of the 260 that is already sitting in
-- `confirmed_minor`. Observed on the live ledger: correcting that exact row reported
-- +251 owed instead of -9 -- the old value was never being subtracted, only the new
-- one added.
--
-- The fix is the same idiom this file already uses everywhere else: an anchor, plus
-- everything that happened since it. What "happened" to an edited row is not its
-- value -- that is a snapshot, not an event -- it is the CHANGE the edit made, and
-- that has to be recorded at edit time because the pre-edit value is gone the moment
-- the UPDATE commits. transaction_adjustments is that log: one row per edit that
-- actually changes what the transaction contributes, holding the delta before and
-- after.
--
-- A row dated after the anchor still uses its current value directly, as [0019] left
-- it: it was never folded into the confirmed figure, so there is nothing to net
-- against and the whole value is the move, edited or not. A row dated on or before
-- the anchor now contributes only the sum of (new - old) from its adjustments logged
-- after the anchor -- zero if it has never been touched since, which is exactly
-- [0013]'s "backdated before the anchor is not recounted" and [0019]'s "logged
-- before it does not count" behaviour, unchanged.

create table transaction_adjustments (
  id               uuid primary key default gen_random_uuid(),
  transaction_id   uuid not null references transactions(id) on delete cascade,
  old_delta_minor  bigint not null,
  new_delta_minor  bigint not null,
  adjusted_at      timestamptz not null default clock_timestamp()
);

create index txn_adj_txn_idx on transaction_adjustments (transaction_id);
create index txn_adj_at_idx  on transaction_adjustments (adjusted_at);

alter table transaction_adjustments enable row level security;
create policy owner_all on transaction_adjustments for all to authenticated
  using (true) with check (true);

-- The delta formula, duplicated from v_splitwise_position because a trigger cannot
-- select from a view of the row it is still updating. Computed from OLD and NEW so
-- the log captures a change even though the row already holds only the new values by
-- the time anything else could read it.
create or replace function trg_log_splitwise_adjustment() returns trigger
language plpgsql set search_path = public as $$
declare
  old_delta bigint;
  new_delta bigint;
begin
  old_delta := case
    when not old.affects_balance then -old.amount_minor
    when old.direction = 'credit' then
      case when old.settles_split then -old.amount_minor else 0 end
    else old.amount_minor - old.my_share_minor
  end;
  new_delta := case
    when not new.affects_balance then -new.amount_minor
    when new.direction = 'credit' then
      case when new.settles_split then -new.amount_minor else 0 end
    else new.amount_minor - new.my_share_minor
  end;
  if new_delta <> old_delta then
    insert into transaction_adjustments (transaction_id, old_delta_minor, new_delta_minor)
    values (new.id, old_delta, new_delta);
  end if;
  return null; -- AFTER trigger; return value is ignored.
end $$;

create trigger transactions_log_splitwise_adjustment
  after update on transactions
  for each row execute function trg_log_splitwise_adjustment();

-- clock_timestamp() on trg_touch_updated_at was [0020]'s fix for a problem that no
-- longer exists once the moves themselves come from adjusted_at rather than from
-- comparing updated_at to created_at. now() is what every other trigger and default
-- in this schema uses, and there is no reason left for this one to differ.
create or replace function trg_touch_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at := now(); return new; end $$;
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
  eligible as (
    select t.id, t.occurred_at,
           case
             when not t.affects_balance then -t.amount_minor
             when t.direction = 'credit' then
               case when t.settles_split then -t.amount_minor else 0 end
             else t.amount_minor - t.my_share_minor
           end as current_delta
    from transactions t
    where not t.is_transfer
      and t.recurring_rule_id      is null
      and t.planned_transaction_id is null
  ),
  moves as (
    -- Never folded into the confirmed figure: the whole current value is the move.
    select e.current_delta as delta
    from eligible e, anchor
    where e.occurred_at > anchor.taken_at
    union all
    -- Already inside the confirmed figure at whatever it held then. Only a logged
    -- change since the anchor moves it further.
    select adj.new_delta_minor - adj.old_delta_minor as delta
    from eligible e
    join transaction_adjustments adj on adj.transaction_id = e.id
    cross join anchor
    where e.occurred_at <= anchor.taken_at
      and adj.adjusted_at > anchor.taken_at
  )
  select anchor.as_of                                             as confirmed_on,
         anchor.value_minor                                       as confirmed_minor,
         coalesce((select sum(delta) from moves), 0)::bigint       as since_minor,
         (anchor.value_minor
           + coalesce((select sum(delta) from moves), 0))::bigint  as expected_minor,
         (select count(*) from moves where delta <> 0)::int        as moves_since
  from anchor;

comment on view v_splitwise_position is
  'Confirmed Splitwise reading plus the movement every shared transaction implies '
  'since. A row already folded into the reading contributes only the change an edit '
  'makes to it, not the edited value itself [0021].';
