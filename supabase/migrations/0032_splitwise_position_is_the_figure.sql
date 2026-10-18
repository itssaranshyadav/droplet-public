-- 0032: Report the derived Splitwise position in net worth and expose discrepancies from readings.

create or replace view v_splitwise_position with (security_invoker = true) as
  with anchor as (
    select s.as_of, s.taken_at, s.value_minor,
           coalesce(s.derived_minor, s.value_minor) as base_minor
    from asset_snapshots s
    join assets a on a.id = s.asset_id
    where a.name = 'Splitwise'
    order by s.as_of desc, s.taken_at desc
    limit 1
  ),
  eligible as (
    select t.id, t.occurred_at, t.created_at,
           case
             when not t.affects_balance then -t.amount_minor
             when t.direction = 'credit' then
               case when t.settles_split then -t.amount_minor else 0 end
             else t.amount_minor - t.my_share_minor
           end as current_delta
    from transactions t
    where not t.is_transfer

      and t.recurring_rule_id is null
  ),
  moves as (

    select e.current_delta as delta
    from eligible e, anchor
    where e.occurred_at > anchor.taken_at
       or e.created_at  > anchor.taken_at
    union all

    select adj.new_delta_minor - adj.old_delta_minor as delta
    from eligible e
    join transaction_adjustments adj on adj.transaction_id = e.id
    cross join anchor
    where e.occurred_at <= anchor.taken_at
      and e.created_at  <= anchor.taken_at
      and adj.adjusted_at > anchor.taken_at
  )
  select anchor.as_of                                             as confirmed_on,
         anchor.value_minor                                       as confirmed_minor,
         coalesce((select sum(delta) from moves), 0)::bigint       as since_minor,
         (anchor.base_minor
           + coalesce((select sum(delta) from moves), 0))::bigint  as expected_minor,
         (select count(*) from moves where delta <> 0)::int        as moves_since,
         (anchor.base_minor
           + coalesce((select sum(delta) from moves), 0)
           - anchor.value_minor)::bigint                           as gap_minor,

         (anchor.base_minor - anchor.value_minor)::bigint          as unexplained_minor
  from anchor;

comment on view v_splitwise_position is
  'The position Droplet derives, the reading it is anchored on, and two ways of '
  'differing: unexplained_minor is what a reading disagreed by and does not grow as '
  'rows are logged; since_minor is what has been logged since. gap_minor is their sum '
  'and is unchanged from [0025]. expected_minor is what v_net_worth now reports [0032]. '
  'unexplained_minor is last because create-or-replace can only append a column.';

create or replace view v_net_worth with (security_invoker = true) as
  with latest as (
    select distinct on (s.asset_id) s.asset_id, s.as_of, s.value_minor
    from asset_snapshots s
    order by s.asset_id, s.as_of desc
  ),
  derived as (
    select a.id as asset_id, p.expected_minor
    from assets a, v_splitwise_position p
    where a.name = 'Splitwise'
  ),
  held as (
    select coalesce(sum(case when a.is_liability
                             then -coalesce(d.expected_minor, l.value_minor)
                             else  coalesce(d.expected_minor, l.value_minor) end), 0) as minor,
           max(l.as_of) as as_of
    from latest l
    join assets a on a.id = l.asset_id
    left join derived d on d.asset_id = l.asset_id
  ),
  cash as (
    select coalesce(sum(balance_minor), 0) as minor from v_account_balance
  )
  select cash.minor + held.minor as net_worth_minor,
         cash.minor              as cash_minor,
         held.minor              as assets_minor,
         held.as_of              as assets_as_of
  from cash, held
  where exists (select 1 from accounts);

comment on view v_net_worth is
  'Cash from the ledger plus what is held. The Splitwise asset reports its DERIVED '
  'position [0032]; every other asset reports its latest snapshot. assets_as_of is the '
  'date of the last reading, so it still says how stale the measurement behind it is.';

grant select on v_splitwise_position to anon, authenticated, service_role;
grant select on v_net_worth to anon, authenticated, service_role;
