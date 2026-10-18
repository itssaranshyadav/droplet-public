-- Committed outflows post themselves. Inflows never do.
--
-- The asymmetry is the whole point: asserting an inflow arrived when it has not tells
-- you that you hold money you do not. Asserting an outflow left when it has not tells
-- you that you hold less than you do — the safe direction for a savings goal.
--
-- Auto-posting is also what guarantees the commitment link is set, and the link is
-- what keeps 2,18,504.00 of committed spend out of the weekly allowance.

create extension if not exists pg_cron;

create or replace function post_due_commitments(as_of date default null)
returns table (posted_count int, posted_total_minor bigint)
language plpgsql security definer set search_path = public as $$
declare
  d date := coalesce(as_of, (now() at time zone 'Asia/Kolkata')::date);
  n int := 0;
  tot bigint := 0;
begin
  -- 1. Recurring rules: debits only, one row per due date, then advance next_due.
  --    A rule that is several periods overdue catches up one period per run rather
  --    than posting a burst, so a paused project cannot fabricate a spike on restart.
  loop
    with due as (
      select * from recurring_rules
      where is_active and direction = 'debit' and next_due <= d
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

  -- 2. Planned one-offs: the flight, the irregular recharges, the month-end rental.
  with due as (
    select * from planned_transactions
    where not posted and direction = 'debit' and expected_on <= d
    for update skip locked
  ),
  ins as (
    insert into transactions
      (occurred_at, posted_at, amount_minor, my_share_minor, direction,
       account_id, category_id, source, planned_transaction_id)
    select (due.expected_on + time '09:00') at time zone 'Asia/Kolkata',
           due.expected_on, due.amount_minor, due.amount_minor, 'debit',
           due.account_id, due.category_id, 'autopost', due.id
    from due
    returning amount_minor
  ),
  upd as (
    update planned_transactions p set posted = true
    from due where p.id = due.id returning p.id
  )
  select coalesce(posted_count,0) + count(*)::int,
         coalesce(posted_total_minor,0) + coalesce(sum(amount_minor),0)
  from ins into posted_count, posted_total_minor;

  posted_count := coalesce(posted_count, 0);
  posted_total_minor := coalesce(posted_total_minor, 0);
  return next;
end $$;

-- 03:30 UTC = 09:00 IST daily.
select cron.schedule('post-due-commitments', '30 3 * * *',
                     $$select post_due_commitments()$$);

-- Liveness. pg_cron does not retry a skipped run, and a paused project stops the
-- scheduler silently with no alert beyond a row in cron.job_run_details. Exposed as a
-- security-definer function rather than a view: cron.job_run_details lives outside the
-- public schema, and a non-invoker view over it would be readable by anon — the exact
-- hole [FIX-4] closes. Execute is granted to service_role only, so the backup job can
-- read it and the browser cannot.
create or replace function cron_health()
returns table (jobname text, status text, return_message text,
               start_time timestamptz, end_time timestamptz)
language sql security definer set search_path = cron, public as $$
  -- jobname is a column of cron.job, not of cron.job_run_details; the two join on
  -- jobid. left join, so a job that has since been unscheduled still shows its run
  -- history — which is exactly the case this function exists to make visible.
  select j.jobname, d.status, d.return_message, d.start_time, d.end_time
  from cron.job_run_details d
  left join cron.job j on j.jobid = d.jobid
  order by d.start_time desc
  limit 100;
$$;

revoke all on function cron_health() from public, anon, authenticated;
grant execute on function cron_health() to service_role;
