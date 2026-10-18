-- 0029: Count transactions learned after a reading, including backdated transactions.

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
      and t.recurring_rule_id      is null
      and t.planned_transaction_id is null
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
           - anchor.value_minor)::bigint                           as gap_minor
  from anchor;

comment on view v_splitwise_position is
  'The confirmed reading, what Droplet derives, and the gap between them. A row counts '
  'whole when it was never inside the confirmed figure -- dated after the reading, or '
  'logged after it whatever its date [0029]. One that was inside contributes only the '
  'change an edit made since [0021]. The gap persists across saves [0025]. v_net_worth '
  'deliberately does NOT read this view.';

grant select on v_splitwise_position to anon, authenticated, service_role;
