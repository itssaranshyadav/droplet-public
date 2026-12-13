-- 0044: the path to a date, not only the answer on it [8 Nov 2026].
--
-- "What will I have on…" moved from a sheet onto Insights as a card with a graph, by
-- request. A graph needs the bank's projected balance on every day between today and the
-- date asked for, and the client must not rebuild balance_on's arithmetic (rules'
-- `until`, the stipend's last working day, overdue scheduled items, income already
-- logged) to draw it. So this asks balance_on itself, once per day.
--
-- One row per IST day from today to as_of inclusive, at most a year ahead. A date in
-- the past returns today alone. security invoker by default, like balance_on, so RLS
-- still decides what it reads.

create or replace function balance_path(as_of date)
returns table (on_date date, projected_minor bigint)
language sql stable set search_path = public as $$
  with t as (select (now() at time zone 'Asia/Kolkata')::date as today)
  select d::date, (select b.projected_minor from balance_on(d::date) b)
  from t, generate_series(t.today, greatest(t.today, least(as_of, t.today + 366)),
                          interval '1 day') d
  order by 1
$$;

revoke all on function balance_path(date) from public, anon;
grant execute on function balance_path(date) to authenticated, service_role;
