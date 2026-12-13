-- 0047: an auto-pay posts at the time the bank actually takes it [8 Dec 2026].
--
-- A subscription taken at 23:42 on the 8th showed as leaving at 09:00 IST, the time the
-- poster runs, fourteen hours early. A rule now carries its own time in `expected_time` (the column
-- the stipend has had since [0035]); the poster stamps that, and 09:00 when it is null.
--
-- A row stamped later than now() is left out of the balance until its time passes
-- [FIX-6], which is the point: at 10:00 the money has not left yet.
--
-- Numbered 0047 because 0046 sits on an unmerged branch.

create or replace function public.post_due_commitments(as_of date default null::date)
returns table(posted_count integer, posted_total_minor bigint)
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  d date := coalesce(as_of, (now() at time zone 'Asia/Kolkata')::date);
  n int := 0;
  tot bigint := 0;
begin
  loop
    with due as (
      select * from recurring_rules
      where is_active and direction = 'debit' and next_due <= d
        and (until is null or next_due <= until)
      order by next_due limit 1 for update skip locked
    ),
    ins as (
      insert into transactions
        (occurred_at, posted_at, amount_minor, my_share_minor, direction,
         account_id, category_id, source, recurring_rule_id)
      select (due.next_due + coalesce(due.expected_time, time '09:00')) at time zone 'Asia/Kolkata',
             due.next_due, due.amount_minor, due.amount_minor, 'debit',
             due.account_id, due.category_id, 'autopost', due.id
      from due
      returning amount_minor
    ),
    upd as (
      update recurring_rules r set next_due = case due.cadence
          when 'monthly' then due.next_due + interval '1 month'
          when 'weekly'  then due.next_due + interval '7 days'
          when 'yearly'  then due.next_due + interval '1 year'
        end::date
      from due where r.id = due.id returning r.id
    )
    select count(*)::int, coalesce(sum(amount_minor),0) from ins into n, tot;
    exit when n = 0;
    posted_count := coalesce(posted_count,0) + n;
    posted_total_minor := coalesce(posted_total_minor,0) + tot;
  end loop;

  posted_count := coalesce(posted_count, 0);
  posted_total_minor := coalesce(posted_total_minor, 0);
  return next;
end $function$;

-- A rule that posts at a known time of day gets it with
--   update recurring_rules set expected_time = time 'HH:MI' where name = '…';
-- Null keeps 09:00 IST.
