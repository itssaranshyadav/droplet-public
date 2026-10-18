-- Convert the remaining occurrences of a recurring commitment into a drawdown pot.
-- Set rule_name and pot_name below. The pot is computed from the remaining schedule,
-- so committed funds and the goal baseline stay unchanged.
-- Review committed_before = committed_after, then replace ROLLBACK with COMMIT.

begin;

create temp table param on commit drop as
select null::text as rule_name,
       null::text as pot_name;

do $$
begin
  if exists (select 1 from param
             where nullif(btrim(rule_name), '') is null
                or nullif(btrim(pot_name), '') is null) then
    raise exception 'Set rule_name and pot_name at the top of this script';
  end if;
  if (select count(*) from recurring_rules r, param p
      where r.name = p.rule_name and r.is_active and r.direction = 'debit') <> 1 then
    raise exception 'rule_name must identify exactly one active recurring debit';
  end if;
end $$;

create temp table g on commit drop as select * from goals where is_primary;

create temp table before_state on commit drop as
  select committed_remaining_minor c, baseline_weekly_minor b from v_goal_projection;

create temp table remaining on commit drop as
select coalesce(sum(r.amount_minor), 0)::bigint as minor, count(*)::int as n,
       (array_agg(r.category_id))[1] as category_id,
       (array_agg(r.account_id))[1]  as account_id
from recurring_rules r, g, param,
     lateral generate_series(r.next_due, g.target_date,
       case r.cadence
         when 'weekly' then interval '7 days'
         when 'yearly' then interval '1 year'
         else               interval '1 month'
       end) occ
where r.name = param.rule_name and r.is_active and r.direction = 'debit'
  and (r.until is null or occ::date <= r.until);

update recurring_rules r
set until = r.next_due - 1
from param
where r.name = param.rule_name and r.is_active;

insert into planned_transactions
  (name, account_id, category_id, amount_minor, direction, expected_on, confidence, is_pot)
select param.pot_name, rem.account_id, rem.category_id, rem.minor, 'debit',
       g.target_date, 'certain', true
from remaining rem, g, param
where rem.minor > 0;

select (select minor from remaining) / 100.0                       as pot_amount,
       (select n from remaining)                                   as replaced_occurrences,
       (select c from before_state) / 100.0                        as committed_before,
       (select committed_remaining_minor from v_goal_projection) / 100.0
                                                                   as committed_after,
       (select b from before_state) / 100.0                        as baseline_before,
       (select baseline_weekly_minor from goals where is_primary) / 100.0
                                                                   as baseline_after,
       ((select allowance_this_week_minor from v_goal_state) / 100.0)::numeric(12,2)
                                                                   as allowance_now;

rollback;
