-- 0034: Automatically post recurring rules; scheduled commitments are posted manually.

create or replace function post_due_commitments(as_of date default null)
returns table (posted_count int, posted_total_minor bigint)
language plpgsql security definer set search_path = public as $$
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
      select (due.next_due + time '09:00') at time zone 'Asia/Kolkata',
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
end $$;

revoke all on function post_due_commitments(date) from public, anon, authenticated;
grant execute on function post_due_commitments(date) to service_role;
