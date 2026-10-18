-- 0035: Add last-working-day income schedules and an optional arrival time.
-- Configure these fields explicitly in seed data or per-rule setup; no personal schedule is backfilled.

alter table recurring_rules
  add column if not exists pay_rule text
    check (pay_rule is null or pay_rule in ('last_working_day')),
  add column if not exists expected_time time;

comment on column recurring_rules.pay_rule is
  'null steps by cadence; last_working_day lands on the last Monday-to-Friday of each '
  'month. Weekends only -- bank holidays are not modelled [0035].';
comment on column recurring_rules.expected_time is
  'Usual wall-clock arrival time, IST. Prefills the Income sheet; no view reads it [0035].';

create or replace function last_working_day(d date)
returns date language sql immutable as $$
  select e - case extract(isodow from e)::int when 6 then 1 when 7 then 2 else 0 end
  from (select (date_trunc('month', d) + interval '1 month' - interval '1 day')::date as e) x
$$;

comment on function last_working_day(date) is
  'The last Monday-to-Friday of the month d falls in [0035].';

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
    from v_planned_progress p, t
    where p.expected_on > t.today and p.expected_on <= as_of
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
  'last_working_day rule lands on that day, not on the stepped date [0035].';

revoke all on function balance_on(date) from public, anon;
grant execute on function balance_on(date) to authenticated, service_role;
