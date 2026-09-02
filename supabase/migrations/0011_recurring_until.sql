-- Recurring rules had no end date, so every one of them ran forever.
--
-- The internship ends 19 December and the lease with it, but `recurring_rules` could
-- only express "active" or "not". Left alone the auto-poster would have kept debiting
-- rent and the dinner plan into 2027 -- 63,000.00 of charges that never happen, by
-- 31 March, landing silently at 09:00 IST on days nobody was looking.
--
-- Two of those were already contradicted by the documents. PRD 6A: the last dinner
-- block was bought 20 Nov and covers to 20 Dec, so there is no December purchase, yet
-- the rule was due to post one. CLAUDE.md: the lease ends in December, so no January
-- rent applies, yet the rule was due to post it every month.
--
-- `until` is the last date a rule may post, inclusive. Null means indefinite, which is
-- the right default for a rule with no known end.
--
-- The goal is unaffected. v_goal_projection already stopped counting occurrences after
-- target_date, so committed_remaining does not move; this only stops the poster writing
-- rows once the horizon is behind us.

alter table recurring_rules add column until date;

comment on column recurring_rules.until is
  'Last date this rule may post, inclusive. Null means indefinite.';

-- Rent is the one rule that outlives the goal date, by one day. The 20 Dec charge is
-- real and is part of the 18,477.00 reserved so that the 1,40,000 target means
-- 1,40,000 clear -- see the landing projection note in CLAUDE.md. Everything else stops
-- at the goal date, which lands each rule on its own last in-horizon charge:
--
--   Rent          20 Sep, 20 Oct, 20 Nov, 20 Dec      4 charges
--   Dinner plan   20 Sep, 20 Oct, 20 Nov              3   no December block
--   Claude        18 Sep .. 18 Dec                    4
--   Jio           16 Sep .. 16 Dec                    4
--   Netflix       07 Sep .. 07 Dec                    4
--   YouTube       07 Sep .. 07 Dec                    4
--   Spotify       08 Sep .. 08 Dec                    4
--   Stipend       31 Aug, 30 Sep, 30 Oct, 30 Nov      4   credit, never auto-posts
--
-- Those counts are exactly the ones PRD 6A reconciled when the baseline was derived:
-- rent 4x, food 3x, each subscription 4x, Jio 4x, stipend 4x.
update recurring_rules set until = date '2026-12-19';
update recurring_rules set until = date '2026-12-20' where name = 'Rent';

-- The poster stops at `until`. next_due is left where it is rather than advanced or
-- deactivated: the rule then simply never matches again, and the row still records what
-- the commitment was, which is what a later goal will want to read.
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

-- [0004] The poster must stay unreachable by anon: it is security definer, PostgREST
-- publishes every public function at /rest/v1/rpc/<name>, and the caller chooses
-- `as_of`. create or replace resets the grants, so they are reapplied here.
revoke all on function post_due_commitments(date) from public, anon, authenticated;
grant execute on function post_due_commitments(date) to service_role;

-- The projection must respect `until` too, or a rule that has stopped would still be
-- counted as money about to leave.
create or replace view v_goal_projection with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  t as (select (now() at time zone 'Asia/Kolkata')::date as d),
  s as (select * from v_goal_state),
  plan_out as (
    select coalesce(sum(p.amount_minor), 0) as minor, count(*)::int as n
    from planned_transactions p, g
    where not p.posted and p.direction = 'debit'
      and p.expected_on <= g.target_date
  ),
  rec_out as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date, interval '1 month') occ
    where r.is_active and r.direction = 'debit'
      and (r.until is null or occ::date <= r.until)
  ),
  rec_in as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date, interval '1 month') occ
    where r.is_active and r.direction = 'credit'
      and (r.until is null or occ::date <= r.until)
      and not exists (
        select 1 from transactions x
        where x.direction = 'credit'
          and x.category_id = r.category_id
          and date_trunc('month', x.occurred_at at time zone 'Asia/Kolkata')
              = date_trunc('month', occ))
  ),
  cash as (select coalesce(sum(balance_minor), 0) as minor from v_account_balance),
  held as (select coalesce(assets_minor, 0) as minor from v_net_worth),
  spent as (
    select coalesce(sum(d.signed_minor), 0) as minor, count(*)::int as n
    from v_discretionary_txn d
  ),
  spent_before as (
    select coalesce(sum(d.signed_minor), 0) as minor
    from v_discretionary_txn d, t where d.ist_date < t.d
  ),
  base as (
    select g.target_minor, g.target_date, g.start_date, g.baseline_weekly_minor,
           (g.target_date - g.start_date + 1)                      as horizon_days,
           least(t.d - g.start_date + 1, g.target_date - g.start_date + 1)
                                                                   as elapsed_days,
           greatest(least(t.d, g.target_date + 1) - g.start_date, 0) as completed_days,
           s.remaining_days, s.cumulative_drift_minor, s.elapsed_weeks,
           s.spent_this_week_minor,
           (g.target_date - t.d)                                   as days_to_target,
           plan_out.minor + rec_out.minor                          as committed_remaining_minor,
           plan_out.n + rec_out.n                                  as committed_remaining_count,
           rec_in.minor                                            as income_remaining_minor,
           rec_in.n                                                as income_remaining_count,
           cash.minor                                              as cash_minor,
           held.minor                                              as splitwise_minor,
           spent.minor                                             as discretionary_spent_minor,
           spent.n                                                 as discretionary_txn_count,
           spent_before.minor                                      as spent_before_today_minor,
           round(g.baseline_weekly_minor
                 * (g.target_date - g.start_date + 1) / 7.0)::bigint as pool_total_minor,
           round(g.baseline_weekly_minor * s.remaining_days / 7.0)::bigint
             - s.cumulative_drift_minor
             - s.spent_this_week_minor                             as discretionary_remaining_minor
    from g, t, s, plan_out, rec_out, rec_in, cash, held, spent, spent_before
  )
  select b.*,
         round(b.baseline_weekly_minor / 7.0)::bigint             as baseline_daily_minor,
         (b.pool_total_minor - b.discretionary_spent_minor)       as pool_left_minor,
         case when b.completed_days > 0
              then round(b.spent_before_today_minor::numeric / b.completed_days)::bigint
         end                                                      as avg_daily_spend_minor,
         (b.cash_minor + b.splitwise_minor
            + b.income_remaining_minor
            - b.committed_remaining_minor
            - b.discretionary_remaining_minor)                    as projected_landing_minor,
         (b.cash_minor + b.splitwise_minor
            + b.income_remaining_minor
            - b.committed_remaining_minor
            - b.discretionary_remaining_minor
            - b.target_minor)                                     as surplus_minor
  from base b;
