-- 0041: Treat every transaction known at a derived reading as part of its base, including future-dated rows.

create or replace view v_splitwise_position with (security_invoker = true) as
  with anchor as (
    select s.as_of, s.taken_at, s.value_minor,
           coalesce(s.derived_minor, s.value_minor) as base_minor,
           s.derived_minor is not null              as has_derived
    from asset_snapshots s
    join assets a on a.id = s.asset_id
    where a.name = 'Splitwise'
    order by s.as_of desc, s.taken_at desc
    limit 1
  ),
  eligible as (
    select t.id, t.occurred_at, t.created_at,
           splitwise_delta(t) as current_delta
    from transactions t
    where not t.is_transfer

      and t.recurring_rule_id is null
  ),
  moves as (

    select e.current_delta as delta
    from eligible e, anchor
    where e.created_at > anchor.taken_at
       or (not anchor.has_derived and e.occurred_at > anchor.taken_at)
    union all

    select adj.new_delta_minor - adj.old_delta_minor as delta
    from eligible e
    join transaction_adjustments adj on adj.transaction_id = e.id
    cross join anchor
    where e.created_at <= anchor.taken_at
      and (anchor.has_derived or e.occurred_at <= anchor.taken_at)
      and adj.adjusted_at > anchor.taken_at
      and adj.row_counts is null
    union all

    select adj.new_delta_minor - adj.old_delta_minor as delta
    from transaction_adjustments adj
    cross join anchor
    where adj.row_counts
      and adj.row_created_at <= anchor.taken_at
      and (anchor.has_derived or adj.row_occurred_at <= anchor.taken_at)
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
  'and is unchanged from [0025]. expected_minor is what v_net_worth reports [0032]. '
  'A row already inside the reading contributes only the changes made to it since, '
  'including being deleted [0021, 0040]. With a derived base, a row is inside it if '
  'Droplet had it when the reading was taken, whatever its date [0041].';

grant select on v_splitwise_position to anon, authenticated, service_role;
