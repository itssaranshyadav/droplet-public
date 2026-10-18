-- 0025: Store a derived value beside each Splitwise reading so disagreements survive the save.

alter table asset_snapshots
  add column if not exists derived_minor bigint;

comment on column asset_snapshots.value_minor is
  'The figure read off the provider. The measurement, and the only side v_net_worth uses.';
comment on column asset_snapshots.derived_minor is
  'What Droplet derived at the same instant, re-read at write time. Null for snapshots '
  'taken before 0025. The difference from value_minor is a disagreement that survives '
  'the save rather than being absorbed by the new anchor.';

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
  moves as (
    select case
             when not t.affects_balance  then -t.amount_minor
             when t.direction = 'credit' then
               case when t.settles_split then -t.amount_minor else 0 end
             else t.amount_minor - t.my_share_minor
           end as delta
    from transactions t
    cross join anchor
    where t.occurred_at > anchor.taken_at
      and not t.is_transfer
      and t.recurring_rule_id      is null
      and t.planned_transaction_id is null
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
  'The confirmed reading, what Droplet derives, and the gap between them. The gap '
  'persists across saves: entering a figure that disagrees with the derivation records '
  'the disagreement rather than erasing it. v_net_worth deliberately does NOT read this '
  'view -- net worth stays on the measured reading.';

grant select on v_splitwise_position to anon, authenticated, service_role;
