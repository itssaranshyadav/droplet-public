-- 0050: turn a logged expense into a one-off, or back [17 Dec 2026, by request].
--
-- "give me an option in the app itself to change it to one-off. Just a toggle." A payment
-- made through Google Pay is logged by the Shortcut, and everything the Shortcut writes is
-- discretionary [invariant 3]. Some of those are one-offs all the same -- a decision made
-- once, not a usual week -- and until now the only way to say so was to delete the row and
-- add it again through Add a one-off.
--
-- A one-off is a planned row plus a payment carrying its id [invariant 2: commitment is the
-- link column, never the category]. Turning a row into one writes exactly what
-- add_committed_expense writes when posted now, but for a payment that already exists:
--
--   * planned_transactions: named from the note, else the merchant, else the category; the
--     payment's IST date as expected_on; amount = the share (the commitment IS the share,
--     as in add_committed_expense); posted; splitwise_payable when someone else paid, so
--     "Delete, keep it scheduled" can put it back as it was [0039].
--   * the transaction gains planned_transaction_id. Nothing else on it changes: the bank,
--     the share, the date and the Splitwise position all stay where they were. Only
--     counts_spend goes false, which takes it out of the usual week [invariant 4].
--
-- Turning it back unlinks the payment and deletes the planned row. Refused for a planned
-- row that repeats (a recharge: stop it from Commitments), a pot, or one with another
-- payment linked, since deleting the commitment would take those with it.
--
-- Refused outright: a credit, a transfer leg, a row a recurring rule posted, and a share of
-- zero (settling up -- a one-off of nothing commits nothing, as add_committed_expense
-- says).
--
-- The guard trigger refused any shortcut row carrying a link, on insert and on update.
-- Invariant 3 is about what ARRIVES through the Shortcut, so the check now runs on insert
-- only: a row still arrives discretionary by construction, and reclassifying it later is a
-- decision made in the app. Without this the update below would be refused, and so would
-- every later correction of a converted row.
--
-- No goal_changes row: nothing reads the goal [0043].

create or replace function trg_guard_shortcut_category()
returns trigger
language plpgsql set search_path = public as $$
declare allowed boolean;
begin
  if new.source not in ('shortcut', 'app') then return new; end if;

  -- What arrives through the Shortcut is discretionary [invariant 3]. A later update may
  -- link it to a one-off from the app [0050].
  if tg_op = 'INSERT' and new.source = 'shortcut'
     and (new.recurring_rule_id is not null or new.planned_transaction_id is not null) then
    raise exception 'shortcut transactions must not carry a commitment link';
  end if;

  if new.recurring_rule_id is null and new.planned_transaction_id is null then
    select c.discretionary_allowed into allowed from categories c where c.id = new.category_id;
    if allowed is not true then
      raise exception 'category is committed-only and cannot be logged via the Shortcut';
    end if;
  end if;

  return new;
end $$;

create or replace function set_one_off(p_txn uuid, p_on boolean)
returns uuid
language plpgsql security invoker set search_path = public as $$
declare
  v_txn   transactions%rowtype;
  v_plan  planned_transactions%rowtype;
  v_name  text;
  v_id    uuid;
  v_count int;
  v_ok    boolean;
begin
  select * into v_txn from transactions where id = p_txn for update;
  if not found then raise exception 'That entry no longer exists.'; end if;
  if v_txn.direction <> 'debit' then raise exception 'Only money going out can be a one-off.'; end if;
  if v_txn.is_transfer then raise exception 'A transfer can''t be a one-off.'; end if;
  if v_txn.recurring_rule_id is not null then
    raise exception 'This was posted by a recurring bill, so it is already committed.';
  end if;

  if p_on then
    if v_txn.planned_transaction_id is not null then return v_txn.planned_transaction_id; end if;
    if v_txn.my_share_minor <= 0 then
      raise exception 'Your share is zero, so there is nothing to make a one-off of.';
    end if;

    select coalesce(nullif(btrim(v_txn.note), ''), m.name, c.name, 'One-off') into v_name
      from (select 1) x
      left join merchants  m on m.id = v_txn.merchant_id
      left join categories c on c.id = v_txn.category_id;

    insert into planned_transactions
      (name, account_id, category_id, amount_minor, direction, expected_on, confidence,
       posted, splitwise_payable)
    values
      (v_name, v_txn.account_id, v_txn.category_id, v_txn.my_share_minor, 'debit',
       (v_txn.occurred_at at time zone 'Asia/Kolkata')::date, 'certain',
       true, not v_txn.affects_balance)
    returning id into v_id;

    update transactions set planned_transaction_id = v_id where id = p_txn;
    return v_id;
  end if;

  -- Back to an ordinary expense.
  if v_txn.planned_transaction_id is null then return null; end if;
  select * into v_plan from planned_transactions where id = v_txn.planned_transaction_id for update;
  if v_plan.series_id is not null then
    raise exception 'This is a repeating item. Stop it from Commitments instead.';
  end if;
  if v_plan.is_pot then raise exception 'This is a payment from a pot, not a one-off.'; end if;
  select count(*) into v_count from transactions where planned_transaction_id = v_plan.id;
  if v_count > 1 then
    raise exception 'Another payment belongs to “%” too, so it can''t be undone from here.', v_plan.name;
  end if;
  select c.discretionary_allowed into v_ok from categories c where c.id = v_txn.category_id;
  if v_ok is not true then
    raise exception 'Its category only holds committed spending, so it has to stay a one-off.';
  end if;

  update transactions set planned_transaction_id = null where id = p_txn;
  delete from planned_transactions where id = v_plan.id;
  return null;
end $$;

revoke all on function set_one_off(uuid, boolean) from public, anon;
grant execute on function set_one_off(uuid, boolean) to authenticated, service_role;
