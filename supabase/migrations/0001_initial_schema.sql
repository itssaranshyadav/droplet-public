-- Personal Expense Tracker — initial schema
-- Corrected against the PRD §6 DDL. Every deviation is marked [FIX-n] and explained
-- in CLAUDE.md. Do not revert one without reading the note there.

create extension if not exists pgcrypto;

create type account_type   as enum ('bank','credit_card','cash','wallet','broker','other');
create type txn_direction  as enum ('debit','credit');
create type category_kind  as enum ('expense','income','transfer');

create table accounts (
  id                     uuid primary key default gen_random_uuid(),
  name                   text not null unique,
  type                   account_type not null,
  currency               char(3) not null default 'INR',
  is_active              boolean not null default true,
  opening_balance_minor  bigint not null default 0,
  -- [FIX-1] timestamptz, not date. A date anchor truncates to 00:00 UTC = 05:30 IST,
  -- so reconciling at 20:00 IST re-subtracts everything logged earlier that day.
  opening_balance_as_of  timestamptz,
  created_at             timestamptz not null default now()
);

create table categories (
  id        uuid primary key default gen_random_uuid(),
  name      text not null,
  parent_id uuid references categories(id),
  kind      category_kind not null default 'expense',
  -- [FIX-2] Commitment is still determined by source, not category. This flag does
  -- not classify spend; it is an ingest guard. A category marked false may never be
  -- written by the Shortcut, because a committed item logged without its link would
  -- land in drift at full amount (rent = 4.2 weeks of allowance destroyed silently).
  discretionary_allowed boolean not null default true,
  constraint categories_name_parent_uniq unique nulls not distinct (name, parent_id)
);

create table merchants (
  id                  uuid primary key default gen_random_uuid(),
  name                text not null unique,
  default_category_id uuid references categories(id)
);

create table transactions (
  id                uuid primary key default gen_random_uuid(),
  occurred_at       timestamptz not null default now(),
  posted_at         date,
  amount_minor      bigint not null check (amount_minor > 0),
  my_share_minor    bigint not null check (my_share_minor >= 0),
  currency          char(3) not null default 'INR',
  direction         txn_direction not null,
  account_id        uuid not null references accounts(id),
  category_id       uuid references categories(id),
  merchant_id       uuid references merchants(id),
  note              text,
  tags              text[] not null default '{}',
  source            text not null default 'shortcut',   -- shortcut | import | manual | autopost
  external_id       text,
  recurring_rule_id      uuid,
  planned_transaction_id uuid,
  refund_of              uuid,
  check (recurring_rule_id is null or planned_transaction_id is null),
  is_transfer       boolean not null default false,
  transfer_group_id uuid,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  check (my_share_minor <= amount_minor),
  check (not is_transfer or transfer_group_id is not null)
);

create unique index txn_external_uniq on transactions (account_id, external_id)
  where external_id is not null;
create index txn_occurred_idx on transactions (occurred_at desc);
create index txn_cat_idx      on transactions (category_id, occurred_at desc);

create table budgets (
  category_id  uuid not null references categories(id),
  period_month date not null,
  amount_minor bigint not null,
  primary key (category_id, period_month)
);

create table assets (
  id           uuid primary key default gen_random_uuid(),
  name         text not null unique,
  type         text not null,
  is_liability boolean not null default false,
  currency     char(3) not null default 'INR'
);

create table asset_snapshots (
  asset_id    uuid not null references assets(id),
  as_of       date not null,
  value_minor bigint not null,
  primary key (asset_id, as_of)
);

create table recurring_rules (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  account_id   uuid not null references accounts(id),
  category_id  uuid references categories(id),
  amount_minor bigint not null check (amount_minor > 0),
  direction    txn_direction not null,
  cadence      text not null check (cadence in ('monthly','weekly','yearly')),
  day_of_month int,
  next_due     date not null,
  is_active    boolean not null default true
);

-- Irregular, ~28-day and month-end items live here as one dated row per occurrence.
-- Over a seventeen-week horizon a cadence engine earns nothing against twelve typed rows.
create table planned_transactions (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  account_id   uuid references accounts(id),
  category_id  uuid references categories(id),
  amount_minor bigint not null check (amount_minor > 0),
  direction    txn_direction not null,
  expected_on  date not null,
  confidence   text not null default 'likely',
  posted       boolean not null default false
);

create table balance_reconciliations (
  id                  uuid primary key default gen_random_uuid(),
  account_id          uuid not null references accounts(id),
  as_of               timestamptz not null default now(),
  actual_minor        bigint not null,
  derived_minor       bigint not null,
  delta_minor         bigint generated always as (actual_minor - derived_minor) stored,
  note                text
);
create index recon_acct_idx on balance_reconciliations (account_id, as_of desc);

alter table transactions
  add constraint txn_recurring_fk foreign key (recurring_rule_id)
      references recurring_rules(id),
  add constraint txn_planned_fk   foreign key (planned_transaction_id)
      references planned_transactions(id),
  add constraint txn_refund_fk    foreign key (refund_of)
      references transactions(id);

create table goals (
  id                  uuid primary key default gen_random_uuid(),
  name                text not null,
  target_minor        bigint not null check (target_minor > 0),
  target_date         date not null,
  account_id          uuid references accounts(id),
  is_primary          boolean not null default false,
  start_date          date not null default current_date,
  start_balance_minor bigint not null,
  baseline_weekly_minor bigint not null,
  allowance_period    text not null default 'weekly',
  created_at          timestamptz not null default now()
);
create unique index goals_one_primary on goals (is_primary) where is_primary;

create table goal_changes (
  id               uuid primary key default gen_random_uuid(),
  goal_id          uuid not null references goals(id),
  old_target_minor bigint not null,
  new_target_minor bigint not null,
  old_target_date  date   not null,
  new_target_date  date   not null,
  -- [FIX-3] The PRD names three events that require the baseline to move (a stipend
  -- not arriving, the Splitwise receivable slipping, a committed item overshooting)
  -- and gives no column to move it. These make that logged rather than impossible.
  old_baseline_weekly_minor bigint,
  new_baseline_weekly_minor bigint,
  reason           text   not null check (length(trim(reason)) > 0),
  requested_at     timestamptz not null default now(),
  effective_at     timestamptz not null,
  applied          boolean not null default false
);

-- ── Guards ──────────────────────────────────────────────────────────────────

create or replace function trg_touch_updated_at() returns trigger
language plpgsql as $$
begin new.updated_at := now(); return new; end $$;

create trigger transactions_touch before update on transactions
  for each row execute function trg_touch_updated_at();

-- [FIX-2, continued] Hard stop: the Shortcut can never write a committed-only category.
create or replace function trg_guard_shortcut_category() returns trigger
language plpgsql as $$
declare allowed boolean;
begin
  if new.source <> 'shortcut' then return new; end if;
  if new.recurring_rule_id is not null or new.planned_transaction_id is not null then
    raise exception 'shortcut transactions must not carry a commitment link';
  end if;
  select c.discretionary_allowed into allowed from categories c where c.id = new.category_id;
  if allowed is not true then
    raise exception 'category is committed-only and cannot be logged via the Shortcut';
  end if;
  return new;
end $$;

create trigger transactions_guard_shortcut before insert or update on transactions
  for each row execute function trg_guard_shortcut_category();

-- ── Views ───────────────────────────────────────────────────────────────────
-- [FIX-4] Every view sets security_invoker. Without it a view runs as its owner and
-- bypasses RLS entirely: the anon key reads balance, drift and net worth even though
-- the base tables are locked. Verified against Postgres 16 — this is not theoretical.

create view v_spend with (security_invoker = true) as
  -- [FIX-5] IST cast. Without it, 02:00 IST on the 1st buckets into the prior month.
  select t.*, date_trunc('month', t.occurred_at at time zone 'Asia/Kolkata')::date as month
  from transactions t
  where t.direction = 'debit' and not t.is_transfer;

create view v_net_worth with (security_invoker = true) as
  select s.as_of,
         sum(case when a.is_liability then -s.value_minor else s.value_minor end) as net_worth_minor
  from asset_snapshots s join assets a on a.id = s.asset_id
  group by s.as_of;

create view v_account_balance with (security_invoker = true) as
  select a.id as account_id, a.name, a.type,
         a.opening_balance_minor + coalesce(sum(
           case when t.direction = 'credit' then t.amount_minor else -t.amount_minor end
         ), 0) as balance_minor
  from accounts a
  left join transactions t
    on t.account_id = a.id
   and (a.opening_balance_as_of is null or t.occurred_at > a.opening_balance_as_of)
   and t.occurred_at <= now()          -- [FIX-6] future-dated rows are not current balance
  group by a.id, a.name, a.type, a.opening_balance_minor;

-- [FIX-7] Commitment determined by link columns, never by category + account. The PRD
-- states this invariant and then violates it in this view; a meal in a category that
-- also carries a recurring rule would vanish from discretionary entirely.
create view v_discretionary_monthly with (security_invoker = true) as
  select date_trunc('month', t.occurred_at at time zone 'Asia/Kolkata')::date as month,
         sum(case when t.direction = 'debit' then t.my_share_minor else -t.my_share_minor end)
           as spend_minor
  from transactions t
  where not t.is_transfer
    and t.recurring_rule_id is null
    and t.planned_transaction_id is null
    and (t.direction = 'debit' or t.refund_of is not null)
  group by 1;

create view v_goal_weeks with (security_invoker = true) as
  select gs::date as week_start
  from goals g,
       lateral generate_series(
         date_trunc('week', g.start_date),
         date_trunc('week', g.target_date),
         interval '7 days') gs
  where g.is_primary;

create view v_discretionary_weekly with (security_invoker = true) as
  select w.week_start,
         coalesce(sum(
           case when t.direction = 'debit' then  t.my_share_minor
                else                            -t.my_share_minor
           end), 0) as spend_minor,
         count(t.id) as txn_count
  from v_goal_weeks w
  cross join (select * from goals where is_primary limit 1) g
  left join transactions t
    on date_trunc('week', t.occurred_at at time zone 'Asia/Kolkata')::date = w.week_start
   -- [FIX-8] Clip spend to the goal horizon. Baseline is prorated at both boundary
   -- weeks, spend was not — so money spent the day before the goal started was charged
   -- against a 6-day baseline while already sitting inside start_balance_minor.
   and (t.occurred_at at time zone 'Asia/Kolkata')::date between g.start_date and g.target_date
   and not t.is_transfer
   and t.recurring_rule_id      is null
   and t.planned_transaction_id is null
   and (t.direction = 'debit' or (
        -- [FIX-9] A refund nets against drift only if its parent was discretionary.
        -- Unfixed, a cancelled flight injects 20,000.00 of phantom underspend.
        t.refund_of is not null and exists (
          select 1 from transactions p
          where p.id = t.refund_of
            and p.recurring_rule_id is null
            and p.planned_transaction_id is null)))
  group by w.week_start;

create view v_goal_drift with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  bounds as (
    select w.week_start, w.spend_minor, w.txn_count,
           greatest(w.week_start, g.start_date)   as eff_from,
           least(w.week_start + 6, g.target_date) as eff_to,
           g.baseline_weekly_minor,
           -- [FIX-10] A week counts toward drift only once it has fully elapsed in IST.
           -- Unfiltered, the seventeen future weeks each contribute a full negative
           -- baseline: an empty ledger reports -1,28,045.44 of cumulative drift.
           (w.week_start + 6) < (now() at time zone 'Asia/Kolkata')::date as is_elapsed
    from v_discretionary_weekly w cross join g
  )
  select week_start, spend_minor, txn_count, is_elapsed,
         (eff_to - eff_from + 1) as days_in_week,
         round(baseline_weekly_minor * (eff_to - eff_from + 1) / 7.0)::bigint
           as prorated_baseline_minor,
         spend_minor - round(baseline_weekly_minor * (eff_to - eff_from + 1) / 7.0)::bigint
           as week_delta_minor,
         sum(case when is_elapsed then
               spend_minor - round(baseline_weekly_minor * (eff_to - eff_from + 1) / 7.0)::bigint
             else 0 end) over (order by week_start) as cumulative_drift_minor
  from bounds;

-- [FIX-11] One row carrying everything the goal screen needs. The allowance identity
-- lives here, not in the client, so there is exactly one place it can be got wrong.
-- remaining_days is derived from dates, which retires the PRD's 116-vs-117 ambiguity.
create view v_goal_state with (security_invoker = true) as
  with g as (select * from goals where is_primary limit 1),
  today as (select (now() at time zone 'Asia/Kolkata')::date as d),
  cur as (
    select g.*, t.d,
           date_trunc('week', t.d)::date as week_start,
           greatest(date_trunc('week', t.d)::date, g.start_date) as eff_from,
           least(date_trunc('week', t.d)::date + 6, g.target_date) as eff_to
    from g cross join today t
  ),
  drift as (
    select coalesce(max(cumulative_drift_minor) filter (where is_elapsed), 0) as d_minor,
           count(*) filter (where is_elapsed) as elapsed_weeks
    from v_goal_drift
  ),
  spent as (
    select coalesce(max(w.spend_minor), 0) as s_minor
    from v_discretionary_weekly w, cur where w.week_start = cur.week_start
  )
  select cur.name, cur.target_minor, cur.target_date, cur.start_date,
         cur.baseline_weekly_minor, cur.week_start, cur.d as today,
         drift.elapsed_weeks,
         drift.d_minor                                 as cumulative_drift_minor,
         (cur.target_date - cur.eff_from + 1)          as remaining_days,
         (cur.eff_to - cur.eff_from + 1)               as days_in_week,
         greatest(cur.eff_to - cur.d + 1, 0)           as days_left_in_week,
         round(
           (cur.baseline_weekly_minor
             - drift.d_minor * 7.0 / nullif(cur.target_date - cur.eff_from + 1, 0))
           * (cur.eff_to - cur.eff_from + 1) / 7.0
         )::bigint                                     as allowance_this_week_minor,
         spent.s_minor                                 as spent_this_week_minor,
         (cur.target_date - cur.eff_from + 1) < 7      as is_final_week
  from cur, drift, spent;
