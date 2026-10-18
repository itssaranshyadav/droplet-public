-- 0038: Allow deleting a commitment payment to release or reopen its scheduled commitment.

create or replace function cancel_planned_commitment(
  p_id  uuid,
  p_why text default 'cancelled'
)
returns table (
  freed_minor        bigint,
  old_baseline_minor bigint,
  new_baseline_minor bigint,
  planned_name       text
)
language plpgsql security invoker set search_path = public as $$
declare
  p      planned_transactions%rowtype;
  g      goals%rowtype;
  held   bigint := 0;
  rem    int;
  old_b  bigint;
  new_b  bigint;
begin
  select * into p from planned_transactions where id = p_id for update;
  if not found then raise exception 'No such commitment'; end if;
  if p.is_pot then raise exception 'A pot is not cancelled here'; end if;
  if p.direction <> 'debit' then raise exception 'Only a debit can be cancelled here'; end if;
  if exists (select 1 from transactions t where t.planned_transaction_id = p.id) then
    raise exception 'A payment is still linked to this commitment';
  end if;

  select * into g from goals where is_primary;
  old_b := g.baseline_weekly_minor;
  new_b := old_b;

  if p.expected_on <= g.target_date then
    held := planned_baseline_held(p.id);
  end if;
  select remaining_days into rem from v_goal_state;

  delete from planned_transactions where id = p.id;

  if held <> 0 and coalesce(rem, 0) >= 1 then
    new_b := old_b + round(held * 7.0 / rem)::bigint;
    insert into goal_changes
      (goal_id, old_target_minor, new_target_minor, old_target_date, new_target_date,
       old_baseline_weekly_minor, new_baseline_weekly_minor, reason, effective_at, applied)
    values
      (g.id, g.target_minor, g.target_minor, g.target_date, g.target_date,
       old_b, new_b,
       format('Removed commitment "%s" (%s) -- %s', p.name,
              to_char(held / 100.0, 'FM999999990.00'), p_why),
       clock_timestamp(), true);
    update goals set baseline_weekly_minor = new_b where id = g.id;
  else
    held := 0;
  end if;

  freed_minor := held;
  old_baseline_minor := old_b;
  new_baseline_minor := new_b;
  planned_name := p.name;
  return next;
end $$;

create or replace function delete_committed_payment(
  p_txn    uuid,
  p_cancel boolean default false
)
returns table (
  kind               text,
  freed_minor        bigint,
  old_baseline_minor bigint,
  new_baseline_minor bigint,
  planned_name       text
)
language plpgsql security invoker set search_path = public as $$
declare
  tx     transactions%rowtype;
  p      planned_transactions%rowtype;
  others int;
  c      record;
  b      bigint;
begin
  select * into tx from transactions where id = p_txn for update;
  if not found then raise exception 'No such entry'; end if;
  if tx.planned_transaction_id is null then
    raise exception 'This is not the payment of a scheduled item';
  end if;
  select * into p from planned_transactions where id = tx.planned_transaction_id for update;

  select count(*) into others from transactions t
   where t.planned_transaction_id = p.id and t.id <> tx.id;

  select baseline_weekly_minor into b from goals where is_primary;
  planned_name := p.name;
  old_baseline_minor := b;
  new_baseline_minor := b;
  freed_minor := 0;

  if p.is_pot then
    delete from transactions where id = tx.id;
    kind := 'draw';
    return next; return;
  end if;

  if others > 0 then
    if p_cancel then
      raise exception 'Another payment is linked to this commitment; delete that first';
    end if;
    delete from transactions where id = tx.id;
    kind := 'payment';
    return next; return;
  end if;

  delete from transactions where id = tx.id;

  if p_cancel then
    select * into c from cancel_planned_commitment(p.id, 'its payment was deleted');
    kind := 'cancelled';
    freed_minor := c.freed_minor;
    old_baseline_minor := c.old_baseline_minor;
    new_baseline_minor := c.new_baseline_minor;
  else

    update planned_transactions set posted = false where id = p.id;
    kind := 'rescheduled';
  end if;
  return next;
end $$;

comment on function cancel_planned_commitment(uuid, text) is
  'Remove a planned commitment that has no payment and give the baseline back what it '
  'holds for it. Also the repair for one orphaned by deleting its payment [0038].';
comment on function delete_committed_payment(uuid, boolean) is
  'Delete the payment of a scheduled item and either cancel the commitment (freeing the '
  'baseline) or put it back on the pending list [0038].';

revoke all on function cancel_planned_commitment(uuid, text) from public, anon;
grant execute on function cancel_planned_commitment(uuid, text) to authenticated, service_role;
revoke all on function delete_committed_payment(uuid, boolean) from public, anon;
grant execute on function delete_committed_payment(uuid, boolean) to authenticated, service_role;
