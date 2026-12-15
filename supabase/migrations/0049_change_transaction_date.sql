-- 0049: change the date of a logged transaction [15 Dec 2026, by request].
--
-- "give me an option to change the date of the transaction when it's logged, and put the
-- rules so that after the date is changed the amount is shown towards that week, not the
-- original."
--
-- The week half needs nothing new. Every week is computed from occurred_at in IST
-- (v_spend_week, v_txn_feed, Today's day strip), so a row whose date moves is counted in
-- the week it now falls in, and the week it left drops by the same amount. What this
-- function adds is the set of rules that keep the rest of the ledger meaning what it did:
--
--   * Only the day moves. The time of day is kept, so the row sorts where it did within
--     a day, and a row moved to today at a time still to come is stamped now: a row dated
--     after now() is left out of the bank balance until it arrives [FIX-6].
--   * Not in the future. /ingest refuses more than a day ahead for the same reason, and a
--     future row would be charged to a week not yet lived [0005].
--   * Not at or before the account's opening anchor. The opening balance already contains
--     everything before it, so a row moved there would silently drop out of the balance,
--     the same guard transfer_to_savings carries [0043].
--   * Not a transfer leg: it is half of one movement, and its pair would stay where it was.
--   * Not a row a recurring rule posted or received (rent, a subscription, the stipend).
--     Its date is the rule's occurrence: Income decides "received" by it and balance_on
--     matches income by month, so moving it would make an occurrence look unreceived or
--     received twice. Correct the amount, or delete it, instead.
--
-- What does not move: the Splitwise position. With a derived reading [0025] whether a row
-- is inside the reading is decided by created_at alone [0041], and created_at is untouched.
-- A bank reconciliation stored its derived side when it was taken [0018], so history there
-- is unchanged too.
--
-- security invoker, so RLS decides which rows it can touch, as for every other writer.

create or replace function change_transaction_date(p_id uuid, p_date date)
returns timestamptz
language plpgsql security invoker set search_path = public as $$
declare
  v_txn     transactions%rowtype;
  v_anchor  timestamptz;
  v_today   date := (now() at time zone 'Asia/Kolkata')::date;
  v_new     timestamptz;
begin
  if p_date is null then
    raise exception 'pick a date';
  end if;

  select * into v_txn from transactions where id = p_id for update;
  if not found then
    raise exception 'transaction not found';
  end if;

  if v_txn.is_transfer then
    raise exception 'a transfer cannot be moved on its own: it is half of one movement';
  end if;
  if v_txn.recurring_rule_id is not null then
    raise exception 'this was posted by a recurring rule, so its date is the rule''s; correct the amount or delete it instead';
  end if;
  if p_date > v_today then
    raise exception 'that date has not happened yet';
  end if;

  -- The same wall-clock time on the new day, in IST.
  v_new := (p_date + (v_txn.occurred_at at time zone 'Asia/Kolkata')::time)
             at time zone 'Asia/Kolkata';
  if v_new > now() then
    v_new := now();
  end if;

  select opening_balance_as_of into v_anchor from accounts where id = v_txn.account_id;
  if v_anchor is not null and v_new <= v_anchor then
    raise exception 'the bank balance starts on %; a date on or before it would drop this out of the balance',
      to_char(v_anchor at time zone 'Asia/Kolkata', 'DD Mon YYYY');
  end if;

  if v_new = v_txn.occurred_at then
    return v_new;
  end if;

  update transactions set occurred_at = v_new where id = p_id;
  return v_new;
end $$;

revoke all on function change_transaction_date(uuid, date) from public, anon;
grant execute on function change_transaction_date(uuid, date) to authenticated, service_role;

comment on function change_transaction_date(uuid, date) is
  'Moves a transaction to another IST day, keeping its time of day (capped at now). Refuses '
  'transfer legs, recurring-rule rows, future dates and dates at or before the account''s '
  'opening anchor. The week it counts toward follows from occurred_at [0049].';
