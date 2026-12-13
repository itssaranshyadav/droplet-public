-- 0045: scheduled items keep coming, and auto-pays outlive the old goal [8 Nov 2026].
--
-- By request: "for the scheduled and one-off ones, continue them, and there should be an
-- option for me to remove those". Phone recharges every 28 or 84 days, a rental bill at
-- each month's end -- each stopped at the last row
-- someone typed, so the pending list ran dry and "What will I have on…" stopped
-- counting them after January.
--
-- A SERIES is what repeats; the rows it writes are ordinary planned_transactions, so
-- everything that already reads them (Commitments, Post now, balance_on, the change
-- log, "and the later ones") works unchanged. A true one-off has no series and never
-- repeats.
--
--   planned_series      name stem, amount, category, account, the step, last_on
--   extend_planned_series()  writes each active series forward to today + 90 days
--   stop_planned_series(id)  ends a series and removes its upcoming rows
--
-- `last_on` is the date of the last occurrence the series WROTE, not max(expected_on)
-- of its rows: removing one upcoming row, or moving its date, must not make the next
-- run write it again.
--
-- The amount follows the latest-dated pending row of the series (a trigger), so
-- changing a bill with "Also change the later ones" also changes the ones not yet
-- written. Changing a single earlier row leaves the series alone.

create table planned_series (
  id                uuid primary key default gen_random_uuid(),
  stem              text not null,
  account_id        uuid references accounts(id),
  category_id       uuid references categories(id),
  amount_minor      bigint not null check (amount_minor > 0),
  -- Either a fixed number of days, or the last day of each month.
  step_days         int check (step_days between 1 and 366),
  month_end         boolean not null default false,
  splitwise_payable boolean not null default false,
  last_on           date not null,
  active            boolean not null default true,
  created_at        timestamptz not null default now(),
  check ((step_days is null) = month_end)
);

alter table planned_series enable row level security;
create policy owner_all on planned_series for all to authenticated using (true) with check (true);

alter table planned_transactions
  add column series_id uuid references planned_series(id) on delete set null;
create index planned_series_idx on planned_transactions (series_id, expected_on);

-- The occurrence after d.
create or replace function planned_series_next(s planned_series, d date)
returns date language sql immutable as $$
  select case when s.month_end
    then (date_trunc('month', d) + interval '2 months' - interval '1 day')::date
    else d + s.step_days end
$$;

create or replace function extend_planned_series(p_horizon_days int default 90)
returns int language plpgsql security invoker set search_path = public as $$
declare
  s planned_series;
  d date;
  horizon date := (now() at time zone 'Asia/Kolkata')::date + p_horizon_days;
  written int := 0;
begin
  for s in select * from planned_series where active for update loop
    d := planned_series_next(s, s.last_on);
    while d <= horizon loop
      insert into planned_transactions
        (name, account_id, category_id, amount_minor, direction, expected_on,
         splitwise_payable, series_id)
      values (s.stem || ' ' || to_char(d, 'Mon'), s.account_id, s.category_id,
              s.amount_minor, 'debit', d, s.splitwise_payable, s.id);
      update planned_series set last_on = d where id = s.id;
      s.last_on := d;
      written := written + 1;
      d := planned_series_next(s, d);
    end loop;
  end loop;
  return written;
end $$;

-- Ends the series and removes what it has not happened yet: unposted rows dated after
-- today. An overdue unposted one stays on the pending list -- it is a bill still owed.
-- Posted rows are history and are never touched.
create or replace function stop_planned_series(p_id uuid)
returns int language plpgsql security invoker set search_path = public as $$
declare removed int;
begin
  update planned_series set active = false where id = p_id and active;
  if not found then raise exception 'That series is not running'; end if;
  delete from planned_transactions
   where series_id = p_id and not posted
     and expected_on > (now() at time zone 'Asia/Kolkata')::date
     and not exists (select 1 from transactions t where t.planned_transaction_id = planned_transactions.id);
  get diagnostics removed = row_count;
  return removed;
end $$;

create or replace function planned_series_follow_amount()
returns trigger language plpgsql security invoker set search_path = public as $$
begin
  if new.series_id is not null and not new.posted
     and new.amount_minor is distinct from old.amount_minor
     and new.expected_on = (select max(expected_on) from planned_transactions
                             where series_id = new.series_id) then
    update planned_series set amount_minor = new.amount_minor where id = new.series_id;
  end if;
  return new;
end $$;

create trigger trg_planned_series_follow_amount
  after update of amount_minor on planned_transactions
  for each row execute function planned_series_follow_amount();

revoke all on function extend_planned_series(int), stop_planned_series(uuid) from public, anon;
grant execute on function extend_planned_series(int), stop_planned_series(uuid)
  to authenticated, service_role;

-- ── Existing rows ──────────────────────────────────────────────────────────────────
-- A ledger that already has repeating planned rows adopts them by inserting a
-- planned_series row per stem (stem, account, category, amount, step_days or month_end,
-- last_on = the latest row's date) and setting series_id on those rows. A fresh
-- database has none; supabase/seed.sql adds an example series.

select extend_planned_series();

-- 03:35 UTC = 09:05 IST, five minutes after the poster.
select cron.schedule('extend-planned-series', '35 3 * * *', $$select extend_planned_series()$$);

-- ── Auto-pays outlive the goal ──────────────────────────────────────────────────────
-- Recurring rules whose `until` was the goal's date [0011] can be made indefinite with
-- `update recurring_rules set until = null where …`, the goal being gone [0043]. Which
-- rules that is depends on the ledger, so nothing is changed here.
