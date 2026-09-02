-- Single-tenant RLS. No user_id column anywhere: there is exactly one account, and
-- any authenticated request is that account.
--
-- Two traps this file exists to avoid:
--   1. Enabling RLS on a table and forgetting its policy returns an EMPTY RESULT, not
--      an error. A missed table looks like missing data and gets debugged in the UI.
--      So enable and policy are generated together, from one list.
--   2. Views bypass RLS unless created with security_invoker = true. That is handled
--      in 0001; the verification query at the bottom of this file proves it stuck.

do $$
declare t text;
begin
  foreach t in array array[
    'accounts','categories','merchants','transactions','budgets','assets',
    'asset_snapshots','recurring_rules','planned_transactions','goals',
    'goal_changes','balance_reconciliations'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format(
      'create policy owner_all on %I for all to authenticated using (true) with check (true)', t);
  end loop;
end $$;

-- Verification. Both queries must return zero rows. Run them after every migration.
--
--   -- (a) every table has RLS on and exactly one policy
--   select c.relname
--   from pg_class c join pg_namespace n on n.oid = c.relnamespace
--   where n.nspname = 'public' and c.relkind = 'r'
--     and (not c.relrowsecurity
--          or (select count(*) from pg_policy p where p.polrelid = c.oid) <> 1);
--
--   -- (b) every view runs as invoker
--   select relname from pg_class
--   where relkind = 'v' and relnamespace = 'public'::regnamespace
--     and coalesce(array_to_string(reloptions, ','), '') not like '%security_invoker=true%';
