-- 0046 — a one-off is written in one transaction, and three helpers stop trusting the
-- caller's search_path.
--
-- 1. addCommittedExpense() made two client inserts: the planned row, then the payment.
--    If the second failed (a dropped connection, a constraint) the first stayed behind as
--    a commitment marked posted with nothing paying it -- the orphan [0038] describes, and
--    nothing on a screen shows it. add_committed_expense() writes both or neither.
--    security invoker, so RLS and the Shortcut guard trigger decide exactly as they did
--    for the two direct inserts. The client still converts rupees to paise before it
--    calls (the same Math.round the rest of api.ts uses); the function re-checks every
--    figure so a bad call cannot write a row the table's checks would not.
--
-- 2. last_working_day, planned_series_next and planned_stem had no pinned search_path and
--    anon could execute them. They are pure helpers, not SECURITY DEFINER, so this was
--    hygiene rather than a hole; pinning and restricting them closes the advisor's finding.
--
-- Deploy order: database first, then the app that calls add_committed_expense.
-- Revert: drop function add_committed_expense(text, text, bigint, date, boolean, timestamptz, boolean, bigint);

create or replace function add_committed_expense(
  p_name           text,
  p_category       text,
  p_amount_minor   bigint,
  p_expected_on    date,
  p_post_now       boolean,
  p_occurred_at    timestamptz default null,
  p_affects_balance boolean default true,
  p_share_minor    bigint default null
) returns uuid
language plpgsql security invoker set search_path = public as $$
declare
  v_share bigint := coalesce(p_share_minor, p_amount_minor);
  v_acct  uuid;
  v_cat   uuid;
  v_plan  uuid;
begin
  if p_name is null or btrim(p_name) = '' then raise exception 'A one-off needs a name.'; end if;
  if p_amount_minor is null or p_amount_minor <= 0 then raise exception 'Not a valid amount'; end if;
  if v_share <= 0 or v_share > p_amount_minor then
    raise exception 'Your share must be above zero and no more than the amount';
  end if;
  if p_expected_on is null then raise exception 'A one-off needs a date.'; end if;
  if p_post_now and p_occurred_at is not null and p_occurred_at > now() + interval '24 hours' then
    raise exception 'A payment can''t be dated more than a day ahead.';
  end if;

  select id into v_acct from accounts where role = 'spending' and is_active;
  if v_acct is null then raise exception 'There is no spending account.'; end if;
  select id into v_cat from categories where name = p_category;
  if v_cat is null then raise exception 'Unknown category "%"', p_category; end if;

  -- The commitment is your share, not the bill [invariant 5].
  insert into planned_transactions
    (name, account_id, category_id, amount_minor, direction, expected_on, confidence, posted)
  values
    (btrim(p_name), v_acct, v_cat, v_share, 'debit', p_expected_on, 'certain', p_post_now)
  returning id into v_plan;

  if p_post_now then
    insert into transactions
      (occurred_at, posted_at, amount_minor, my_share_minor, direction, account_id,
       category_id, source, planned_transaction_id, affects_balance)
    values
      (coalesce(p_occurred_at, now()), p_expected_on, p_amount_minor, v_share, 'debit', v_acct,
       v_cat, 'app', v_plan, coalesce(p_affects_balance, true));
  end if;

  return v_plan;
end $$;

revoke all on function add_committed_expense(text, text, bigint, date, boolean, timestamptz, boolean, bigint)
  from public, anon;
grant execute on function add_committed_expense(text, text, bigint, date, boolean, timestamptz, boolean, bigint)
  to authenticated, service_role;

comment on function add_committed_expense(text, text, bigint, date, boolean, timestamptz, boolean, bigint) is
  'A one-off: the planned row and, if paid now, its payment, in one transaction [0046].';

alter function last_working_day(date)                    set search_path = public;
alter function planned_series_next(planned_series, date) set search_path = public;
alter function planned_stem(text)                        set search_path = public;
revoke execute on function last_working_day(date)                    from public, anon;
revoke execute on function planned_series_next(planned_series, date) from public, anon;
revoke execute on function planned_stem(text)                        from public, anon;
grant  execute on function last_working_day(date)                    to authenticated, service_role;
grant  execute on function planned_series_next(planned_series, date) to authenticated, service_role;
grant  execute on function planned_stem(text)                        to authenticated, service_role;
