-- 0040: Preserve adjustment history when transactions are deleted or reinserted.

create or replace function splitwise_delta(t transactions) returns bigint
language sql immutable set search_path = public as $$
  select case
    when not t.affects_balance then -t.amount_minor
    when t.direction = 'credit' then
      case when t.settles_split then -t.amount_minor else 0 end
    else t.amount_minor - t.my_share_minor
  end
$$;

alter table transaction_adjustments
  drop constraint transaction_adjustments_transaction_id_fkey;

alter table transaction_adjustments
  add column row_created_at  timestamptz,
  add column row_occurred_at timestamptz,
  add column row_counts      boolean;

alter table transaction_adjustments
  add constraint txn_adj_stamp_complete
  check (row_counts is null
         or (row_created_at is not null and row_occurred_at is not null));

comment on column transaction_adjustments.row_counts is
  'Null: a change made to the row as it exists now, read through the live join. Not '
  'null: stamped with row_created_at and row_occurred_at when the row was deleted or '
  're-inserted, so the position can still place the event against the anchor after the '
  'row is gone [0040]. True when the view counted the row at all.';

create or replace function trg_log_splitwise_adjustment() returns trigger
language plpgsql set search_path = public as $$
declare
  old_delta bigint := splitwise_delta(old);
  new_delta bigint := splitwise_delta(new);
begin
  if new_delta <> old_delta then
    insert into transaction_adjustments (transaction_id, old_delta_minor, new_delta_minor)
    values (new.id, old_delta, new_delta);
  end if;
  return null;
end $$;

create or replace function trg_log_splitwise_deletion() returns trigger
language plpgsql set search_path = public as $$
declare
  old_delta bigint := splitwise_delta(old);
  counted   boolean := not old.is_transfer and old.recurring_rule_id is null;
begin

  if counted and old_delta <> 0 then
    insert into transaction_adjustments (transaction_id, old_delta_minor, new_delta_minor)
    values (old.id, old_delta, 0);
  end if;

  update transaction_adjustments
     set row_created_at  = old.created_at,
         row_occurred_at = old.occurred_at,
         row_counts      = counted
   where transaction_id = old.id
     and row_counts is null;

  return null;
end $$;

create trigger transactions_log_splitwise_deletion
  after delete on transactions
  for each row execute function trg_log_splitwise_deletion();

create or replace function trg_log_splitwise_reinsertion() returns trigger
language plpgsql set search_path = public as $$
declare
  new_delta bigint := splitwise_delta(new);
begin
  if not new.is_transfer and new.recurring_rule_id is null and new_delta <> 0
     and exists (select 1 from transaction_adjustments
                  where transaction_id = new.id and row_counts is not null) then
    insert into transaction_adjustments
      (transaction_id, old_delta_minor, new_delta_minor,
       row_created_at, row_occurred_at, row_counts)
    values (new.id, 0, new_delta, new.created_at, new.occurred_at, true);
  end if;
  return null;
end $$;

create trigger transactions_log_splitwise_reinsertion
  after insert on transactions
  for each row execute function trg_log_splitwise_reinsertion();

create or replace view v_splitwise_position with (security_invoker = true) as
  with anchor as (
    select s.as_of, s.taken_at, s.value_minor,
           coalesce(s.derived_minor, s.value_minor) as base_minor
    from asset_snapshots s
    join assets a on a.id = s.asset_id
    where a.name = 'Splitwise'
    order by s.as_of desc, s.taken_at desc
    limit 1
  ),
  eligible as (
    select t.id, t.occurred_at, t.created_at,
           splitwise_delta(t) as current_delta
    from transactions t
    where not t.is_transfer

      and t.recurring_rule_id is null
  ),
  moves as (

    select e.current_delta as delta
    from eligible e, anchor
    where e.occurred_at > anchor.taken_at
       or e.created_at  > anchor.taken_at
    union all

    select adj.new_delta_minor - adj.old_delta_minor as delta
    from eligible e
    join transaction_adjustments adj on adj.transaction_id = e.id
    cross join anchor
    where e.occurred_at <= anchor.taken_at
      and e.created_at  <= anchor.taken_at
      and adj.adjusted_at > anchor.taken_at
      and adj.row_counts is null
    union all

    select adj.new_delta_minor - adj.old_delta_minor as delta
    from transaction_adjustments adj
    cross join anchor
    where adj.row_counts
      and adj.row_occurred_at <= anchor.taken_at
      and adj.row_created_at  <= anchor.taken_at
      and adj.adjusted_at > anchor.taken_at
  )
  select anchor.as_of                                             as confirmed_on,
         anchor.value_minor                                       as confirmed_minor,
         coalesce((select sum(delta) from moves), 0)::bigint       as since_minor,
         (anchor.base_minor
           + coalesce((select sum(delta) from moves), 0))::bigint  as expected_minor,
         (select count(*) from moves where delta <> 0)::int        as moves_since,
         (anchor.base_minor
           + coalesce((select sum(delta) from moves), 0)
           - anchor.value_minor)::bigint                           as gap_minor,
         (anchor.base_minor - anchor.value_minor)::bigint          as unexplained_minor
  from anchor;

comment on view v_splitwise_position is
  'The position Droplet derives, the reading it is anchored on, and two ways of '
  'differing: unexplained_minor is what a reading disagreed by and does not grow as '
  'rows are logged; since_minor is what has been logged since. gap_minor is their sum '
  'and is unchanged from [0025]. expected_minor is what v_net_worth reports [0032]. '
  'A row already inside the reading contributes only the changes made to it since, '
  'including being deleted [0021, 0040].';

grant select on v_splitwise_position to anon, authenticated, service_role;
