-- 0039: Include overdue scheduled commitments in projections and guard payment deletion choices.

create or replace function balance_on(as_of date)
returns table (
  asked_for            date,
  days_ahead           int,
  bank_now_minor       bigint,
  avg_daily_minor      bigint,
  discretionary_minor  bigint,
  committed_minor      bigint,
  committed_count      int,
  income_minor         bigint,
  income_count         int,
  projected_minor      bigint
)
language sql
stable
security invoker
set search_path = public
as $$
  with t as (select (now() at time zone 'Asia/Kolkata')::date as today),
  n as (select greatest(as_of - (select today from t), 0)::int as days),
  bank as (select balance_minor as minor from v_account_balance),
  rate as (select coalesce(avg_daily_spend_minor, 0) as minor from v_goal_projection),

  rec_out as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, t,
         lateral generate_series(r.next_due, as_of,
           case r.cadence
             when 'weekly' then interval '7 days'
             when 'yearly' then interval '1 year'
             else               interval '1 month'
           end) occ
    where r.is_active and r.direction = 'debit'
      and (r.until is null or occ::date <= r.until)
      and occ::date > t.today
  ),

  plan_out as (
    select coalesce(sum(p.left_minor), 0) as minor, count(*)::int as n
    from v_planned_progress p
    where p.expected_on <= as_of
  ),

  rec_in as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, t,
         lateral generate_series(r.next_due, as_of + 31,
           case r.cadence
             when 'weekly' then interval '7 days'
             when 'yearly' then interval '1 year'
             else               interval '1 month'
           end) occ,
         lateral (select case when r.pay_rule = 'last_working_day'
                              then last_working_day(occ::date)
                              else occ::date end as d) due
    where r.is_active and r.direction = 'credit'
      and (r.until is null or due.d <= r.until)
      and due.d > t.today
      and due.d <= as_of
      and not exists (
        select 1 from transactions x
        where x.direction = 'credit'
          and x.recurring_rule_id = r.id
          and date_trunc(
                case r.cadence when 'weekly' then 'week'
                               when 'yearly' then 'year'
                               else               'month' end,
                x.occurred_at at time zone 'Asia/Kolkata')
              = date_trunc(
                case r.cadence when 'weekly' then 'week'
                               when 'yearly' then 'year'
                               else               'month' end,
                due.d::timestamp))
  )

  select as_of,
         n.days,
         bank.minor,
         rate.minor,
         (rate.minor * n.days)::bigint                          as discretionary_minor,
         (rec_out.minor + plan_out.minor)::bigint               as committed_minor,
         (rec_out.n + plan_out.n)                               as committed_count,
         rec_in.minor                                           as income_minor,
         rec_in.n                                               as income_count,
         (bank.minor
           - rate.minor * n.days
           - rec_out.minor - plan_out.minor
           + rec_in.minor)::bigint                              as projected_minor
  from n, bank, rate, rec_out, plan_out, rec_in;
$$;

comment on function balance_on(date) is
  'What the bank holds on a given date: the balance now, less the daily average across '
  'the days between, less committed money due in that window, plus income due in it. '
  'Counted from tomorrow -- today is already inside the balance [0031]. Income on a '
  'last_working_day rule lands on that day, not on the stepped date [0035]. A scheduled '
  'item that is due or overdue and unposted is still owed, and counted [0039].';

revoke all on function balance_on(date) from public, anon;
grant execute on function balance_on(date) to authenticated, service_role;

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

  if not p_cancel and (tx.my_share_minor <> tx.amount_minor
                       or (not tx.affects_balance and not p.splitwise_payable)) then
    raise exception 'This payment was split or paid on Splitwise, so it cannot go back on the list as it was; cancel it and add it again';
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
