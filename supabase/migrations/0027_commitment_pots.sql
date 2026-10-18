-- 0027: Support commitment pots, track their remaining funds, and keep them out of automatic posting.

alter table planned_transactions
  add column if not exists is_pot boolean not null default false;

comment on column planned_transactions.is_pot is
  'Drawn down by hand in instalments rather than posted whole on expected_on. '
  'amount_minor is the ceiling; v_planned_progress carries what is left [0027].';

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

    where not posted and not is_pot and direction = 'debit' and expected_on <= d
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

revoke all on function post_due_commitments(date) from public, anon, authenticated;
grant execute on function post_due_commitments(date) to service_role;

create or replace view v_goal_projection with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  t as (select (now() at time zone 'Asia/Kolkata')::date as d),
  s as (select * from v_goal_state),

  plan_out as (
    select coalesce(sum(greatest(p.amount_minor - coalesce(paid.minor, 0), 0)), 0) as minor,
           count(*) filter (where p.amount_minor > coalesce(paid.minor, 0))::int   as n
    from planned_transactions p
    cross join g
    left join lateral (
      select coalesce(sum(x.amount_minor), 0) as minor
      from transactions x
      where x.planned_transaction_id = p.id and x.direction = 'debit'
    ) paid on true
    where not p.posted and p.direction = 'debit'
      and p.expected_on <= g.target_date
  ),

  rec_out as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date,
           case r.cadence
             when 'weekly' then interval '7 days'
             when 'yearly' then interval '1 year'
             else                 interval '1 month'
           end) occ
    where r.is_active and r.direction = 'debit'
      and (r.until is null or occ::date <= r.until)
  ),
  rec_in as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, g,
         lateral generate_series(r.next_due, g.target_date,
           case r.cadence
             when 'weekly' then interval '7 days'
             when 'yearly' then interval '1 year'
             else                 interval '1 month'
           end) occ
    where r.is_active and r.direction = 'credit'
      and (r.until is null or occ::date <= r.until)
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
                occ))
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

  pool_total as (
    select round(coalesce(sum(
             bh.baseline_weekly_minor::numeric
             * (least(g.target_date, bh.period_end)
                - greatest(g.start_date, bh.period_start) + 1)
           ), 0) / 7.0)::bigint as minor
    from g
    left join v_goal_baseline_history bh
      on bh.period_start <= g.target_date and bh.period_end >= g.start_date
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
           pool_total.minor                                        as pool_total_minor,
           round(g.baseline_weekly_minor * s.remaining_days / 7.0)::bigint
             - s.cumulative_drift_minor
             - s.spent_this_week_minor                             as discretionary_remaining_minor
    from g, t, s, plan_out, rec_out, rec_in, cash, held, spent, spent_before, pool_total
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

create or replace view v_planned_progress with (security_invoker = true) as
  select p.id,
         p.name,
         p.expected_on,
         p.amount_minor,
         coalesce(paid.minor, 0)                                        as drawn_minor,
         greatest(p.amount_minor - coalesce(paid.minor, 0), 0)           as left_minor,
         greatest(coalesce(paid.minor, 0) - p.amount_minor, 0)           as over_minor,
         coalesce(paid.n, 0)                                             as draw_count,
         coalesce(paid.last_on, null)                                    as last_drawn_on,

         p.is_pot
  from planned_transactions p
  left join lateral (
    select coalesce(sum(x.amount_minor), 0) as minor,
           count(*)::int                    as n,
           max((x.occurred_at at time zone 'Asia/Kolkata')::date) as last_on
    from transactions x
    where x.planned_transaction_id = p.id and x.direction = 'debit'
  ) paid on true
  where not p.posted and p.direction = 'debit';

comment on view v_planned_progress is
  'Each unposted committed item with what has been drawn against it. A pot -- one '
  'planned row paid in several instalments -- is the case this exists for; an '
  'ordinary commitment reads drawn 0 and left = amount until it posts [0027].';

grant select on v_planned_progress to anon, authenticated, service_role;

comment on view v_goal_projection is
  'Does this land on the target. Committed money still to leave counts what is LEFT '
  'of each planned row -- a pot drawn down in parts is committed only for its '
  'remainder [0027]. pool_total replays baseline history [0024].';

grant select on v_goal_projection to anon, authenticated, service_role;
