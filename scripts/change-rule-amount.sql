-- Change a recurring commitment amount and adjust its goal baseline in one transaction.
-- Set rule_name and new_amount_minor below; monetary input is integer paise.
-- Posted occurrences inside the goal horizon are corrected along with future ones.
-- Review the output, then replace ROLLBACK with COMMIT.

begin;

create temp table param on commit drop as
select null::text as rule_name,
       null::bigint as new_amount_minor;

do $$
begin
  if exists (select 1 from param
             where nullif(btrim(rule_name), '') is null
                or new_amount_minor is null or new_amount_minor <= 0) then
    raise exception 'Set rule_name and a positive new_amount_minor at the top of this script';
  end if;
  if (select count(*) from recurring_rules r, param p
      where r.name = p.rule_name) <> 1
     or not exists (select 1 from recurring_rules r, param p
                    where r.name = p.rule_name and r.direction = 'debit') then
    raise exception 'rule_name must identify exactly one recurring debit';
  end if;
end $$;

create temp table g on commit drop as select * from goals where is_primary;

create temp table r on commit drop as
  select rr.* from recurring_rules rr, param where rr.name = param.rule_name;

create temp table future_n on commit drop as
select count(*)::int as n
from r, g,
     lateral generate_series(r.next_due, g.target_date,
       case r.cadence
         when 'weekly' then interval '7 days'
         when 'yearly' then interval '1 year'
         else               interval '1 month'
       end) occ
where r.is_active and r.direction = 'debit'
  and (r.until is null or occ::date <= r.until);

create temp table posted_rows on commit drop as
select t.id, t.amount_minor
from transactions t, r, g
where t.recurring_rule_id = r.id
  and t.posted_at between g.start_date and g.target_date;

create temp table delta on commit drop as
select (select n from future_n)                          as n_future,
       (select count(*)::int from posted_rows)           as n_posted,
       ((select n from future_n) + (select count(*) from posted_rows))
         * ((select new_amount_minor from param) - (select amount_minor from r))
                                                         as change_minor;

update recurring_rules rr
set amount_minor = (select new_amount_minor from param)
from param where rr.name = param.rule_name;

update transactions t
set amount_minor   = (select new_amount_minor from param),
    my_share_minor = (select new_amount_minor from param)
from posted_rows p where t.id = p.id;

with calc as (
  select g.id, g.target_minor, g.target_date,
         g.baseline_weekly_minor as old_b,

         g.baseline_weekly_minor
           - round(d.change_minor::numeric
                   / (g.target_date
                      - greatest(date_trunc('week',
                            (now() at time zone 'Asia/Kolkata')::date)::date,
                          g.start_date) + 1) * 7)::bigint               as new_b,
         d.change_minor, d.n_future, d.n_posted
  from g, delta d
),
logged as (
  insert into goal_changes (goal_id, old_target_minor, new_target_minor,
                            old_target_date, new_target_date,
                            old_baseline_weekly_minor, new_baseline_weekly_minor,
                            reason, effective_at, applied)
  select c.id, c.target_minor, c.target_minor, c.target_date, c.target_date,
         c.old_b, c.new_b,
         (select rule_name from param) || ' set to '
           || ((select new_amount_minor from param) / 100.0)::numeric(12,2)
           || ' across ' || (c.n_future + c.n_posted) || ' occurrence(s) in the horizon, '
           || c.n_posted || ' already posted and corrected on the ledger; committed '
           || 'spend moves by ' || (c.change_minor / 100.0)::numeric(12,2),
         clock_timestamp(), true

  from calc c where c.change_minor <> 0 returning 1
)
update goals set baseline_weekly_minor = calc.new_b
from calc where goals.id = calc.id;

select (select n_future from delta)                              as occurrences_ahead,
       (select n_posted from delta)                              as ledger_rows_corrected,
       ((select change_minor from delta) / 100.0)::numeric(12,2) as committed_change,
       (baseline_weekly_minor / 100.0)::numeric(12,2)            as new_baseline,
       ((select allowance_this_week_minor from v_goal_state) / 100.0)::numeric(12,2)
                                                                 as allowance_now,
       ((select balance_minor from v_account_balance) / 100.0)::numeric(12,2)
                                                                 as bank_now
from goals where is_primary;

rollback;
