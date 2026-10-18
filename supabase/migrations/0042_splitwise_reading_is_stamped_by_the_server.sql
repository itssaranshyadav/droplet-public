-- 0042: Save Splitwise readings with exact amount parsing and dates and timestamps from the database clock.

create or replace function save_splitwise_reading(p_rupees text) returns date
language plpgsql set search_path = public as $$
declare
  v_asset   uuid;
  v_value   bigint;
  v_derived bigint;
  v_as_of   date := (clock_timestamp() at time zone 'Asia/Kolkata')::date;
begin
  if p_rupees is null
     or p_rupees !~ '^\s*[+-]?([0-9]{1,9}(\.[0-9]{0,2})?|\.[0-9]{1,2})\s*$' then
    raise exception 'That isn''t a number. Use digits, a minus sign if you owe, and at most two decimals.';
  end if;

  v_value := (btrim(p_rupees)::numeric * 100)::bigint;

  select id into v_asset from assets where name = 'Splitwise';
  if v_asset is null then raise exception 'No Splitwise asset row exists'; end if;

  select expected_minor into v_derived from v_splitwise_position;
  if v_derived is null then v_derived := v_value; end if;

  insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
  values (v_asset, v_as_of, v_value, v_derived, clock_timestamp())
  on conflict (asset_id, as_of) do update
    set value_minor   = excluded.value_minor,
        derived_minor = excluded.derived_minor,
        taken_at      = excluded.taken_at;

  return v_as_of;
end $$;

revoke all on function save_splitwise_reading(text) from public, anon;
grant execute on function save_splitwise_reading(text) to authenticated, service_role;

comment on function save_splitwise_reading(text) is
  'Saves a Splitwise reading. The figure is the rupees as typed; derived_minor is read '
  'here, at write time; as_of and taken_at come from the database clock, never the '
  'caller''s [0042].';
