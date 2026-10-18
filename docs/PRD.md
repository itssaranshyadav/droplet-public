> Historical design notes. Current implementation: [LLM.md](../LLM.md). The current seed uses independent synthetic figures, so the older worked amounts below are not seed expectations.

> **Figures in this repository are scaled from the real ledger by a constant factor.**
> Every ratio, derivation and assertion is therefore exact and internally consistent,
> but no amount here is an actual balance, stipend or bill.

> SUPERSEDED. The §6 DDL has 11 known defects, reproduced and fixed in
> supabase/migrations/. Where this file and CLAUDE.md disagree, CLAUDE.md is correct.
> Kept for the rejected-alternatives reasoning only.

# Personal Expense Tracker & Financial Planner — PRD

**Status:** Architecture locked, pre-implementation
**Owner:** Single user (also the only user)
**Currency:** INR
**Active goal:** ₹3,00,000 by end of day Saturday 19 December 2026, clear of rent through 20 December and mobile recharges through 13 January 2027. Period-scoped — retires when the internship ends.
**Last updated:** 25 August 2026

---

## 1. Problem Statement

I have no real-time visibility into where my money goes. Expenses happen throughout the day across UPI, cards, and cash, and by the time I try to reconstruct a month from bank statements, the context is gone — I know ₹4,300 left the account but not what it bought or whether it was my share or someone else's. Existing apps either require handing over bank credentials, cost money, or bury the logging flow four taps deep, which is why every previous attempt died within three weeks.

The cost of not solving it: no budget can be set against numbers I don't have, and net worth is a figure I estimate rather than know.

## 2. Goals

1. **Logging takes under 10 seconds and under 4 taps**, initiated from the Action Button without unlocking into an app.
2. **A month's spending is fully accounted for** — every debit either logged in real time or captured in the monthly statement reconciliation, with no double-counting of transfers.
3. **Category-level spend is queryable** for any window, distinguishing money that left my account from money that was actually my expense.
4. **Net worth is a known number**, snapshotted monthly rather than estimated.
5. **I can answer "how much will I have on date X"** with a defensible range, and see the gap between that and a target I've set.
6. **Zero recurring cost and zero third-party access to my accounts or mailbox.**

## 3. Non-Goals

| Not doing | Why |
|---|---|
| Modelling other people in split expenses | Splitwise already does settlement and stays external. This system stores only my share, entered by hand via `my_share_minor`. No integration. Parked, not proposed: Splitwise has a free API, and `external_id` would make pulling my share idempotent if manual entry ever becomes tedious. |
| Investment tracking of any kind — holdings, returns, XIRR, NAV history | Cut entirely. Requires per-instrument cashflows plus price history from CAMS/KFintech and broker exports. `assets` / `asset_snapshots` remain, but only as **manual value entries** — "MF portfolio: ₹3,00,000 as of August" is one row, no holdings underneath it. That is all net worth needs. |
| Email or SMS parsing of bank alerts | Gmail's API has no per-sender scope; `gmail.readonly` exposes the entire mailbox. Rejected on privacy grounds, not on effort. |
| Native iOS app | Xcode is macOS-only. No Mac, no budget for one. |
| Multi-user / auth beyond one account | Single user. Adding it later is cheap; designing for it now is waste. |
| Multi-currency | All spend is INR. Schema carries a `currency` column so this isn't foreclosed. |
| Automatic bank connection (Plaid-style aggregators) | Cost, and credential exposure. |

## 4. Constraints

- **Devices:** iPhone 17 (iOS 26), Windows laptop. No Mac.
- **Budget:** ₹0 recurring. One existing Claude subscription; GitHub Student Developer Pack available.
- **Privacy:** No service gets read access to my mailbox or my bank credentials. This is a hard constraint, not a preference.
- **Build environment:** Windows. Node toolchain. Claude Code for the repo work.

---

## 5. Architecture

```
iPhone Shortcut  (Action Button / Lock Screen / Siri)
        │  HTTPS POST + bearer token
        ▼
Supabase Edge Function  /ingest        ← holds the service key
        │
        ▼
Supabase Postgres  ──────────────────────────────┐
        │                                        │
        │  anon key + RLS                        │  weekly cron
        ▼                                        ▼
Static PWA on Cloudflare Pages          GitHub Actions → private repo
(Vite + React, installed to Home Screen)   (CSV backup)
```

### Key architectural decisions

**The dashboard is a static build, not server-rendered.** No Node host, no server components. The client talks to Supabase directly via the JS client, with RLS as the security boundary (single-tenant policy — see §6) — the anon key is designed to be public. Aggregations live in Postgres views and RPC functions so computation stays in the database and payloads stay small.

*Rationale:* this makes the host interchangeable. Cloudflare Pages, Netlify, Vercel, GitHub Pages are all a rebuild and a DNS change apart. It removes hosting lock-in as a category of concern rather than answering it.

**The ingest endpoint is a Supabase Edge Function holding a bearer token**, not a direct PostgREST call with the anon key baked into the Shortcut. Shortcuts are inspectable; the service key never touches the phone.

**The Supabase table editor is the correction UI for P0.** No admin screens get built until logging has proven itself.

### Stack

| Layer | Choice | Cost |
|---|---|---|
| Database | Supabase Postgres (free) | ₹0 |
| Ingest API | Supabase Edge Functions | ₹0 |
| Frontend host | Cloudflare Pages | ₹0 — unlimited bandwidth and requests |
| Backup | GitHub Actions → private repo (GitHub Pro via Student Pack) | ₹0 |
| Domain | Namecheap `.me` via Student Pack, or `*.pages.dev` | ₹0 year one |
| Frontend | Vite + React, PWA | — |

**Sizing check:** ~1 KB per transaction row including indexes and Postgres overhead. At 100 transactions/month that is ~1.2 MB/year against a 500 MB cap. Not a constraint in any realistic timeframe. Egress and Edge Function invocations are similarly nowhere near their limits.

---

## 6. Data Model

### Non-negotiable invariants

These four are cheap now and expensive to retrofit. They are the reason the schema looks the way it does.

1. **Money is `bigint` in paise.** Never float, never rounded at display time.
2. **Transfers are two legs sharing a `transfer_group_id`, flagged `is_transfer`.** Without this, logging ₹40k of card spend and then the ₹40k bill payment reads as ₹80k of expense. Every spend aggregate filters `where not is_transfer`.
3. **`occurred_at` is separate from `posted_at`.** Spend on the 30th, posts on the 2nd. Without both, month boundaries lie and reconciliation is guesswork.
4. **`external_id` is unique per account.** Makes statement re-imports idempotent — run the same CSV twice, get zero duplicates.

Plus one that came out of the Splitwise question: **`amount_minor` is what left the account; `my_share_minor` is what I actually spent.** They default equal. Expense analytics read `my_share_minor`; cash flow reads `amount_minor`.

### Schema

```sql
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
  -- Reconciliation anchor. Rewritten whenever I check the real bank balance,
  -- so a missed log costs accuracy for a month rather than permanently.
  opening_balance_minor  bigint not null default 0,
  opening_balance_as_of  date,
  created_at             timestamptz not null default now()
);

create table categories (
  id        uuid primary key default gen_random_uuid(),
  name      text not null,
  parent_id uuid references categories(id),
  kind      category_kind not null default 'expense',
  constraint categories_name_parent_uniq unique nulls not distinct (name, parent_id)
);
-- `unique nulls not distinct` requires PG15+. Without it, Postgres treats NULL
-- parent_ids as distinct and you can create ten top-level categories named "Food".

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
  source            text not null default 'shortcut',   -- shortcut | import | manual
  external_id       text,
  -- Either link marks this transaction as ALREADY COMMITTED: its money was
  -- subtracted before baseline_weekly was computed, so it must never reach
  -- drift. Explicit links, not category+account matching, which is too coarse.
  -- FK constraints are added after recurring_rules / planned_transactions exist.
  recurring_rule_id      uuid,
  planned_transaction_id uuid,
  -- Set on a credit that reverses an earlier discretionary debit. Distinguishes a
  -- refund (must NET AGAINST drift) from a Splitwise settlement credit (must NOT —
  -- only my_share was ever in drift). Both are credits; opposite treatment.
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
  period_month date not null,          -- always the 1st of the month
  amount_minor bigint not null,
  primary key (category_id, period_month)
);

create table assets (
  id           uuid primary key default gen_random_uuid(),
  name         text not null unique,
  type         text not null,          -- bank | mf | equity | epf | ppf | fd | gold | property | loan
  is_liability boolean not null default false,
  currency     char(3) not null default 'INR'
);

create table asset_snapshots (
  asset_id    uuid not null references assets(id),
  as_of       date not null,
  value_minor bigint not null,
  primary key (asset_id, as_of)
);

create view v_spend as
  select t.*, date_trunc('month', t.occurred_at) as month
  from transactions t
  where t.direction = 'debit' and not t.is_transfer;

create view v_net_worth as
  select s.as_of,
         sum(case when a.is_liability then -s.value_minor else s.value_minor end) as net_worth_minor
  from asset_snapshots s join assets a on a.id = s.asset_id
  group by s.as_of;

-- ── Goals & projection (tables land in P0, feature ships in P3) ──────────────

create table recurring_rules (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  account_id   uuid not null references accounts(id),
  category_id  uuid references categories(id),
  amount_minor bigint not null check (amount_minor > 0),
  direction    txn_direction not null,
  cadence      text not null,              -- monthly | weekly | yearly
  day_of_month int,
  next_due     date not null,
  is_active    boolean not null default true
);

-- Known one-off future items: a flight in November, a laptop in March.
create table planned_transactions (
  id           uuid primary key default gen_random_uuid(),
  name         text not null,
  account_id   uuid references accounts(id),
  category_id  uuid references categories(id),
  amount_minor bigint not null check (amount_minor > 0),
  direction    txn_direction not null,
  expected_on  date not null,
  confidence   text not null default 'likely'   -- certain | likely | maybe
);

-- Every time the real bank balance is checked, a row lands here and the anchor on
-- `accounts` is rewritten. delta_minor is the gap between what the logs implied and
-- what the bank actually says: logging accuracy, measured rather than assumed.
create table balance_reconciliations (
  id                  uuid primary key default gen_random_uuid(),
  account_id          uuid not null references accounts(id),
  as_of               timestamptz not null default now(),
  actual_minor        bigint not null,   -- what the bank app says
  derived_minor       bigint not null,   -- what v_account_balance said just before
  delta_minor         bigint generated always as (actual_minor - derived_minor) stored,
  note                text
);
create index recon_acct_idx on balance_reconciliations (account_id, as_of desc);

-- Deferred FKs: transactions is created before these tables, so the constraints
-- are attached here rather than inline.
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
  account_id          uuid references accounts(id),   -- null = across all accounts
  is_primary          boolean not null default false,
  -- Baseline anchor, frozen at goal creation. Never rewritten by spending;
  -- only by an explicit, logged goal change. Drift is meaningless without it.
  start_date          date not null default current_date,
  start_balance_minor bigint not null,
  baseline_weekly_minor bigint not null,
  allowance_period    text not null default 'weekly',  -- weekly | daily | monthly
  created_at          timestamptz not null default now()
);
create unique index goals_one_primary on goals (is_primary) where is_primary;

-- Permanent audit of target revisions. Reductions and date extensions carry a
-- 48h cooling-off; increases apply immediately. `reason` is mandatory — the
-- forced articulation is the point, and this log is the only friction mechanism
-- that survives direct database access.
create table goal_changes (
  id               uuid primary key default gen_random_uuid(),
  goal_id          uuid not null references goals(id),
  old_target_minor bigint not null,
  new_target_minor bigint not null,
  old_target_date  date   not null,
  new_target_date  date   not null,
  reason           text   not null check (length(trim(reason)) > 0),
  requested_at     timestamptz not null default now(),
  effective_at     timestamptz not null,
  applied          boolean not null default false
);

-- Current balance per account, anchored on the last reconciliation.
create view v_account_balance as
  select a.id as account_id,
         a.name,
         a.opening_balance_minor + coalesce(sum(
           case when t.direction = 'credit' then t.amount_minor else -t.amount_minor end
         ), 0) as balance_minor
  from accounts a
  left join transactions t
    on t.account_id = a.id
   and (a.opening_balance_as_of is null
        or t.occurred_at >= a.opening_balance_as_of)
  group by a.id, a.name, a.opening_balance_minor;

-- Monthly discretionary spend: excludes transfers and anything a recurring
-- rule already accounts for. Feeds the run-rate percentiles.
create view v_discretionary_monthly as
  select date_trunc('month', t.occurred_at)::date as month,
         sum(t.my_share_minor) as spend_minor
  from transactions t
  where t.direction = 'debit'
    and not t.is_transfer
    and not exists (
      select 1 from recurring_rules r
      where r.category_id = t.category_id
        and r.account_id  = t.account_id
        and r.is_active
    )
  group by 1;

-- Every ISO week the goal spans, including weeks with zero transactions.
-- WITHOUT THIS a quiet week produces no row in the aggregate, is absent from
-- v_goal_drift entirely, and banks ₹0 instead of a full week of negative drift.
create view v_goal_weeks as
  select gs::date as week_start
  from goals g,
       lateral generate_series(
         date_trunc('week', g.start_date),
         date_trunc('week', g.target_date),
         interval '7 days') gs
  where g.is_primary;

-- Discretionary spend by ISO week (Monday start) in IST.
-- TIMEZONE IS LOAD-BEARING: occurred_at is timestamptz and Supabase runs UTC.
-- Without the AT TIME ZONE cast, anything logged between 00:00 and 05:30 IST on a
-- Monday buckets into the PREVIOUS week — and late-night spend is exactly the
-- discretionary spend this view exists to measure.
create view v_discretionary_weekly as
  select w.week_start,
         coalesce(sum(
           case when t.direction = 'debit' then  t.my_share_minor
                else                            -t.my_share_minor   -- refunds net off
           end), 0) as spend_minor,
         count(t.id) as txn_count
  from v_goal_weeks w
  left join transactions t
    on date_trunc('week', t.occurred_at at time zone 'Asia/Kolkata')::date = w.week_start
   and not t.is_transfer
   and t.recurring_rule_id      is null   -- committed spend never reaches drift
   and t.planned_transaction_id is null   -- ...nor does a planned one-off (the flight)
   and (t.direction = 'debit' or t.refund_of is not null)  -- settlements excluded
  group by w.week_start;

-- Cumulative drift against the frozen baseline. Positive = behind plan.
-- Partial weeks at both horizon boundaries are prorated: the goal starts Tue 25 Aug
-- (6 days of the 24 Aug ISO week) and ends Sat 19 Dec (6 days of the 14 Dec week).
-- Comparing a 6-day week against a full-week baseline credits ~₹547 of phantom
-- underspend per boundary — an error in the flattering direction.
create view v_goal_drift as
  with g as (select * from goals where is_primary limit 1),
  bounds as (
    select w.week_start,
           w.spend_minor,
           w.txn_count,
           greatest(w.week_start, g.start_date)   as eff_from,
           least(w.week_start + 6, g.target_date) as eff_to,
           g.baseline_weekly_minor
    from v_discretionary_weekly w cross join g
  )
  select week_start,
         spend_minor,
         txn_count,
         (eff_to - eff_from + 1) as days_in_week,
         (baseline_weekly_minor * (eff_to - eff_from + 1) / 7)::bigint as prorated_baseline_minor,
         spend_minor - (baseline_weekly_minor * (eff_to - eff_from + 1) / 7)::bigint as week_delta_minor,
         sum(spend_minor - (baseline_weekly_minor * (eff_to - eff_from + 1) / 7)::bigint)
           over (order by week_start) as cumulative_drift_minor
  from bounds;
```

**Canonical allowance formula.** `baseline_weekly_minor` is stored rounded to paise, so `baseline × total_weeks` differs from total discretionary by roughly ₹0.07 over the horizon — negligible as money, but enough that two computation paths disagree. **Compute the allowance in one expression from stored paise; never chain `::bigint`-rounded intermediates.** The identity divides by `weeks_remaining`, so one paise of drift rounding becomes ₹0.07 of allowance error on the final day.

```
allowance_this_week = baseline_weekly_minor − (cumulative_drift_minor × 7 / remaining_days)
```

**`weeks_remaining` is fractional days ÷ 7, never a count of ISO weeks touched.** The horizon spans 17 ISO weeks but only 16.7143 actual weeks; using 17 would understate every allowance by 1.7%.

**Clamp the final week.** As `remaining_days → 0` the identity explodes: ₹800 of drift with one day left yields an allowance of −₹1,770. Arithmetically correct, useless as a display. Inside the final 7 days, show remaining budget as an absolute rupee figure rather than a weekly rate.

**Target scope:** the ₹3,00,000 is measured against bank and cash accounts only. Credit-card accounts are excluded from the goal balance — a card is a liability, and including it would let an unpaid card bill inflate the number.

---

### RLS — single-tenant, deliberately not multi-tenant

No table carries a `user_id` column, so the policy is **not** `auth.uid() = user_id`. There is exactly one account, and any authenticated request is that account:

```sql
-- enable on every table
alter table accounts enable row level security;
-- ... repeat for categories, merchants, transactions, budgets, assets,
--     asset_snapshots, recurring_rules, planned_transactions, goals,
--     goal_changes, balance_reconciliations

-- one policy per table
create policy owner_all on transactions
  for all to authenticated using (true) with check (true);
```

The `anon` role gets no policy at all, so the static frontend must authenticate before any read succeeds — the publishable anon key alone grants nothing.

This is safe only while there is one user. A second person would require a `user_id` column on every table and a full policy rewrite. That is the price of the multi-user non-goal, taken knowingly.

**`weeks_remaining` is fractional days ÷ 7, never a count of ISO weeks touched.** The horizon spans 17 ISO weeks but only 16.7143 actual weeks; using 17 would understate every allowance by 1.7%.

**Target scope:** the ₹3,00,000 is measured against bank and cash accounts only. Credit-card accounts are excluded from the goal balance — a card is a liability, and including it would let an unpaid card bill inflate the number.

---

### Purpose and scope of the goal

The goal is a **behavioural harness for the internship period, not funding earmarked for a purchase.** It runs to 19 December 2026, when the internship ends and college resumes for a final semester. After that date the goal screen retires and its slot shows something else — net worth, or plain spend tracking. Goals return when there is a salary to plan against.

This is why the target is a chosen number rather than a derived one, and why revising it before the harness starts is legitimate in a way that revising it in October would not be.

### Goal definition

**₹3,00,000 on 19 December 2026, clear of rent on 20 December and mobile recharges through 13 January 2027.**

Rent on 20 Dec and the recharges on 23 Dec, 9 Jan and 13 Jan are counted as committed outflows despite landing after the goal date. The lease ends in December, so there is no January rent. Crossing the line and immediately dropping ₹32,000 would make the target decorative.

Subscriptions falling after 19 Dec are **not** reserved. The distinction is cancellability: rent and an expiring prepaid cycle are obligations, a streaming subscription is a decision. December's stipend is excluded — it lands 31 Dec, twelve days past the goal date.

### Public fixture: resource pool

This example is independently invented and corresponds to the current public
`supabase/seed.sql`. Earlier product examples in this document are historical;
the seed is the executable reference for demonstration amounts and schedules.

The example runs from 25 August through 19 December 2026, inclusive: 117 days.
Only commitments inside that horizon enter the baseline. A bill due afterwards
can remain on the schedule without consuming this goal's resource pool.

| Resource | Example amount |
|---|---:|
| Opening bank balance | ₹62,000 |
| Opening Splitwise position | ₹2,100 |
| Four income receipts at ₹48,000 | ₹1,92,000 |
| Total available | ₹2,56,100 |

| In-horizon commitment | Example total |
|---|---:|
| Three rent payments at ₹18,000 | ₹54,000 |
| Writing tools, four payments at ₹1,750 | ₹7,000 |
| Phone plan, four payments at ₹625 | ₹2,500 |
| Video and music services | ₹632 |
| Scheduled flight | ₹8,500 |
| Four shared rental payments at ₹1,850 | ₹7,400 |
| Scheduled mobile recharges | ₹3,030 |
| Dinner pot | ₹9,000 |
| Total committed | ₹92,062 |

The retired dinner rule and cancelled service contribute no future occurrences.
The income rule uses the last weekday of each month; the example arrival time is
09:00 IST. Scheduled payments and pot draws are logged manually, while recurring
debits are posted automatically.

```
  ₹2,56,100  available resources
   −₹92,062  in-horizon commitments
  −₹1,20,000 savings target
  ─────────
    ₹44,038  discretionary pool across 117 days
```

The seed computes `baseline_weekly_minor` from those rows:
`round(4,403,800 × 7 / 117) = 263,475` paise, or **₹2,634.75 per week**.
The pool's daily reference is approximately **₹376.39**. The app derives the
current allowance from this baseline and drift; the daily reference is only an
explanation of the fixture's starting resources.

### Seed data: accounts and categories

**`accounts`** — one row.

| name | type | currency |
|---|---|---|
| SBI Expense | `bank` | INR |

No credit card, so `is_transfer` / `transfer_group_id` stay dormant at P0. They remain in the schema because retrofitting transfer modelling after the fact is painful and the columns cost nothing.

**`categories`** — the full set, so recurring rules and statement imports can classify.

Rent · Rentals · Subscriptions · Food · Travel · Commute · Groceries · Shopping · Health · Misc

**Shortcut menu** — discretionary only, and deliberately a different list.

Lunch · Eating out · Commute · Travel · Groceries · Shopping · Health · Misc

Eight entries, fits one screen without scrolling.

### Balance maintenance: set once, then self-maintaining

`opening_balance_minor` is entered once. Thereafter three streams keep it current:

| Stream | Mechanism | Frequency |
|---|---|---|
| Discretionary expenses | Shortcut → `/ingest` | continuous |
| Committed expenses | auto-post on due date | automatic |
| Stipend | **manual log** | 4× before 19 Dec |

The stipend is manual by design — auto-posting an inflow would assert money arrived when it might not have. Everything else needs no intervention.

**Reconcile monthly anyway, as a measurement rather than a correction.** The derived balance escapes bank fees, rounding differences, interest credits, and card holds settling at a different amount than authorised — none of which have a logging moment. `balance_reconciliations.delta_minor` turns that leakage into a number: under ~₹100/month means the drift figure is trustworthy and the P3 statement import is a formality; ₹2,000 means something structural is leaking, and it is worth knowing in October rather than December.

### Splitwise: cash basis, logged on movement

**Rule: log when money moves in or out of the SBI account.** Never wait for Splitwise to settle. This resolves every case without ambiguity:

| Situation | Log | `amount_minor` | `my_share_minor` |
|---|---|---|---|
| I paid ₹1,000, my share ₹200 | immediately | 1,000 | 200 |
| Settlement of ₹800 arrives | when it lands, as `credit` | 800 | 800 |
| Someone else paid, I owe ₹200 | nothing yet — no money moved | — | — |
| …then I settle my ₹200 | when I pay | 200 | 200 |

`amount_minor` drives `v_account_balance`; `my_share_minor` drives `v_discretionary_weekly`. Two columns doing two different jobs is the whole reason both exist.

**The Shortcut does not prompt for share.** Most transactions are not split, so taxing every log to serve the rare case is the wrong trade. It records the full amount with `my_share_minor = amount_minor`, and the share is corrected in the app once Splitwise resolves.

**Retroactive correction requires no recomputation.** Drift is a view over `transactions`, so editing a past row recomputes history automatically. The error while uncorrected runs in the safe direction — overstated spend, understated allowance — never the reverse.

The ₹6,464 opening receivable follows the same rule: it enters the ledger on the day it lands.

### Commitment is determined by source, not by category

**Category cannot classify commitment, and must never be used to.** Food is both: the ₹7,500 recharge is committed, lunch is discretionary. Travel is both: the ₹20,000 flight is committed, a weekend trip is not.

What resolves it is that committed expenses never pass through the Shortcut. They auto-post on their due dates with `recurring_rule_id` or `planned_transaction_id` already set, and they do not appear in the menu.

> **Invariant: anything arriving via the Shortcut is discretionary, by construction.**

Category exists for analysis — where discretionary money went — not for classification. Building it the other way round means a ₹7,500 dinner tagged "Food" gets silently absorbed as the meal-plan recharge.

Committed items and their links:

| Item | Modelled as | Auto-posts |
|---|---|---|
| Rent | `recurring_rules`, monthly 20th | yes |
| Food plan ₹7,500 | `recurring_rules`, 20th × 3 | yes |
| Flight home ₹20,000 | `planned_transactions`, one-off | yes |
| Subscriptions, Jio, mobile recharges, RentoMojo | `recurring_rules` | yes |
| Stipend | `recurring_rules`, direction `credit` | **no — inflows never auto-post** |

**Lunch is split from Eating out** against the stated list of one "Food" category. Lunch is a fixed cost of showing up; eating out is the discretionary lever. Merged, the largest discretionary line becomes unreadable and drift stops being actionable. Trivially collapsed to one category if preferred.

### Audit trail

Independently rebuilt and verified 25 Aug 2026. Occurrence counts reconciled against the original stated schedule: rent 4×, food 3×, flight 1×, RentoMojo 4×, each subscription 4×, Jio 4×, Mobile #1 2×, #2 2×, #3 6×, #4 2×, stipend 4×. 44 payments, ₹1,09,252. No outflow is dated on or before 25 Aug. August subscription charges (7th, 8th, 16th, 18th) had already been debited and are correctly sunk inside the opening balance rather than double-counted. `weekly ÷ 7` reconciles to `daily` to the paise.

Simulating the full horizon at exactly the baseline rate lands on ₹3,36,954 at 19 Dec, less ₹36,954 of reserved post-goal dues, exactly ₹1,50,000.

### Sensitivity

Ranked by how much each input moves the outcome:

1. **Stipend arrival — dominant, but with more tolerance than "92% of inflow" suggests.** A stipend that is *late* costs nothing unless it lands after 19 Dec; only the November payment has a tight window at 19 days. A stipend that never arrives is ₹1,48,500 against ₹1,28,046 of discretionary and ends the goal outright. Reported employer reliability is 1–2 days, so the realistic exposure is small; the tail is what matters, not the variance.
2. **Flight cost** — ₹20,000 is 16% of discretionary. At ₹15,000 the baseline falls to ₹3,531/week.
3. **Target itself** — each ₹20,000 on the target is worth ₹598/week of allowance.
4. **Food recharge amount** — ₹500 more per block across 3 blocks is ₹1,500, about 3% of discretionary.

₹547/day in Bengaluru with dinner already covered is comfortable rather than tight: weekday transport, coffee, and a weekend outing with real slack left over. This is the loosest the plan has been, and the margin is the buffer against a late stipend.

Note 19 Dec 2026 falls on a Saturday — the goal closes on the highest-variance day of the week.

### Open assumptions in this computation

Each of these was assumed, not stated. Correcting any of them changes the baseline.

- ~~Food plan might be two meals~~ — **resolved 25 Aug: dinner only, one plan.** ₹7,500 per 30-day block confirmed. No change to the baseline.
- **No Jio recharge in January** (₹707). The original schedule named Sep–Dec only; Jio was listed separately from the four numbered recharges.
- **Subscriptions are not reserved past 19 Dec** — treated as cancellable rather than committed.
- **The Splitwise ₹6,464 arrives before 19 Dec.** If it slips, the baseline drops ₹193/week.


## 7. Requirements

**R1. Ingest endpoint.** Supabase Edge Function accepting a POST with amount, category, account, optional note and merchant.
- Given a request with a valid bearer token, when it posts a well-formed payload, then a row appears in `transactions` with `source = 'shortcut'`
- Given a request with a missing or wrong token, then it returns 401 and writes nothing
- Given a malformed amount, then it returns 400 with a readable message rather than inserting a null
- Amounts arrive as rupees and are converted to paise server-side, not client-side

**R2. iOS Shortcut.** Bound to the Action Button.
- Ask for Input (number, decimal keypad) → Choose from Menu (categories, one screen, no submenus) → Choose from Menu (account) → optional note → POST
- Completes in under 10 seconds
- Menus fit one screen without scrolling — this is why the category list is capped at ~10 flat entries

**R3. Weekly backup.** GitHub Actions cron hitting an export endpoint and committing CSVs of `transactions` and `asset_snapshots` to a private repo.
- Runs weekly without manual intervention
- Commits are diffable, so history is recoverable to any week
- **This is P0, not P1.** Supabase's free tier has no backups and no point-in-time recovery, and projects paused for an extended period are deleted. This cron is the only copy of the data that Supabase is not holding.

**R4. Seed data.** `accounts` and `categories` populated. Blocked on the open questions in §10.

**Correction UI for P0 is the Supabase table editor.** Nothing gets built.

### Validation gate

**Log for two weeks before writing any dashboard code.** If the habit doesn't hold, no dashboard rescues it, and the failure costs a weekend instead of a month. Proceed to P1 only if two weeks of logging shows fewer than three days missed.

### P1 — Goal screen (the dashboard v1)

Promoted from P3. The original P3 placement assumed the general case: projecting forward from an unknown discretionary run rate, which needs ~3 months of history to mean anything. That is not this case. The stipend is fixed, the committed expenses are known, and the horizon is 116 days. Only discretionary spend is uncertain — so **invert the arithmetic and solve for it** rather than estimating it:

```
allowed discretionary per month =
    (current balance + stipend×n − committed×n − target) / n

where n = months remaining to target date
```

Computable on day one with zero spend history. The goal generates the budget; expense tracking then measures against a number that means something instead of one that was invented.

**This also reverses the earlier "build no UI for two weeks" position.** That still holds for a full dashboard. It does not hold for this screen, which is small and read-only, and which probably *increases* logging adherence — a visible remaining allowance is a reason to log that a bare transaction list is not.

**Committed expenses never reduce the allowance.** Their money was subtracted before `baseline_weekly` was computed — letting them also consume weekly allowance would charge for them twice. Committed outflows before 19 Dec total ₹1,81,550 against ₹1,28,046 of discretionary; leaking them into drift would drive the allowance permanently negative in week one.

Enforced by both links being null in `v_discretionary_weekly`. The flight home is the trap: it is a `planned_transactions` one-off rather than a recurring rule, so excluding only on `recurring_rule_id` would let ₹20,000 — **2.6 weeks of allowance** — hit drift in a single day. The ₹7,500 food recharge is the same failure at ~1 week, three times over.

**Committed outflows auto-post on their due date. Inflows never auto-post.**

The asymmetry is deliberate, not an inconsistency with the reconciliation model. Asserting an inflow arrived when it has not tells you that you hold money you do not — dangerous. Asserting an outflow left when it has not tells you that you hold less than you do — conservative, and the safe direction for a savings goal. A scheduled job materialises each due committed outflow with its `recurring_rule_id` or `planned_transaction_id` set.

**Consequence: committed expenses are never logged by hand.** Not rent, not the food recharge, not a subscription. The Shortcut handles discretionary spend only — which is why its menu carries no committed categories.

**Two gaps carried forward, named rather than fixed:**

*The reconciliation delta is measured but never acted on.* If reconciliation reveals ₹2,000 of real discretionary spend the logs missed, that money never entered drift — so the allowance stays overstated by ₹2,000 ÷ weeks remaining, permanently. The delta is displayed and then ignored. P1 should offer to book an adjusting transaction **on confirmation**, never automatically: the delta could equally be bank fees, which are not discretionary, and auto-attributing would corrupt drift in the other direction.

*Baseline is frozen but commitments can change.* Rent is confirmed fixed through the horizon and every other committed item is fixed-price, so this is dormant. It becomes live only if a committed amount is ever edited — at which point `baseline_weekly_minor` must be recomputed and logged, and `goal_changes` is the wrong log for it because it is not a target revision.

*Known hole, named rather than fixed:* if a committed item comes in **over** its expected amount, the excess currently escapes drift entirely — it eats the goal silently without moving the allowance. Every committed item here is fixed-price, so today's exposure is near zero. Revisit the moment anything variable joins the list.

**Telling the app the stipend landed: you don't.** There is no per-item confirmation step. Checking the real bank balance and typing it in is strictly more informative — it captures the stipend plus every fee, rounding difference and auto-debit that was never logged. One action, complete correction.

```
reconcile:  accounts.opening_balance_minor = what the bank app says
            accounts.opening_balance_as_of = now
            + a row in balance_reconciliations recording the delta
```

The projection rule that makes this work: **anything dated before the anchor is already inside the reconciled balance and is excluded from the forward model.**

```
projected = reconciled_balance
          + Σ(expected inflows   due after opening_balance_as_of)
          − Σ(committed outflows due after opening_balance_as_of)
          − run rate × remaining days
```

*Invariant worth testing against:* **reconciling never changes the weekly allowance.** Before reconciliation the balance reads low but the model still expects the stipend; after, the balance is correct and the model has one fewer expected inflow. These cancel exactly. Reconciliation changes whether the displayed balance is true and whether the overdue flag fires — never the allowance. Any implementation where reconciling moves the allowance has a double-counting bug.

**Overdue flag** fires only when there is genuinely no evidence a payment arrived:

```
due_date + 5 days < today
AND no credit transaction exists with recurring_rule_id = <this rule>
```

**Keyed on the absence of a logged credit, not on the reconciliation date.** An earlier draft used `opening_balance_as_of < due_date`, treating a reconciliation after the due date as proof of arrival. It is not — reconciling on 1 Sep and seeing a *low* balance produces exactly the same result as seeing a healthy one, so the two cases were indistinguishable. Since the stipend is logged manually, its transaction row is the only unambiguous evidence.

In P0 reconciliation is done by editing `accounts` in the Supabase table editor. P1 adds a single-field action on the goal screen.

**The headline number: what's left this week.**

The largest element on the screen, and the only one glanceable from a lock-screen widget or a countertop:

```
remaining_this_week = allowance_this_week − spent_so_far_this_week
safe_per_day        = remaining_this_week ÷ days_left_in_week
```

Rendered as: *"₹1,847 left this week · 3 days to go · ₹616/day"*. Green while positive, red once negative — going negative mid-week is legitimate and must display honestly rather than clamping at zero, because the overspend is real and lands on next week's allowance.

**Unspent balance rolls forward, it does not expire.** A quiet week produces negative drift, which raises every subsequent week's allowance via the identity below. Envelope-style weekly resets were rejected: they punish underspending and destroy the incentive to bank a cheap week ahead of an expensive one.

**Three supporting numbers, not one:**

| Number | Behaviour | Role |
|---|---|---|
| **Baseline weekly** | Computed once at goal creation, frozen. Only an explicit logged goal change rewrites it. | The plan |
| **Drift** | Cumulative signed sum of (actual − baseline) across every elapsed week. Never resets. Positive = behind. | The scoreboard |
| **This week's allowance** | Recomputed each Monday from drift and time remaining | The instruction |

They are related by identity:

```
allowance_this_week = baseline_weekly − (drift / weeks_remaining)
```

Worked example at the live baseline: ₹3,830/week, a week comes in at ₹4,700, drift becomes ₹870. With 15 weeks remaining, next week's allowance falls to ₹3,772. The consequence is real, spread across the remaining horizon, and visible — and it compounds. One bad week costs ₹58/week; four bad weeks cost ₹250/week and start to bite.

**The goal does not move when spending deviates.** Deviation moves future allowance. This is deliberate: the consequence has to land where it can be acted on.

**Period unit: weekly governs. Daily is derived and advisory only.**

Daily allowance fails on signal-to-noise — discretionary spend is not daily-shaped (₹0 Tuesday, ₹1,800 Saturday), so a daily target reads red three days a week while perfectly on plan, and a signal that cries wolf gets ignored. A week contains one full behavioural cycle (weekdays plus a weekend), so variance collapses at that aggregation. Monthly is too slow to permit correction within the period.

- Weekly: the number scored against
- Daily: `allowance ÷ 7`, shown for in-the-moment reference, never scored
- Monthly: context only

Weeks are ISO (Monday start). Partial weeks at the horizon boundaries are prorated by days elapsed.

**Also on screen:**

- Current balance, target, days remaining
- Spent this week against allowance, with on/off-pace for day-of-week
- **Drift rendered in red when positive (behind plan), green when negative (ahead).** The target amount itself never changes colour or value — only the drift figure moves.
- Gap when off track: "₹12,000 behind. Cut ₹800/week for the remaining 15 weeks, or move the date to 8 Jan."
- Goal change history, permanently visible

**Primary visualization — burn-up, not a drift line.**

X-axis: today → target date. Y-axis: balance. A straight plan line from `start_balance_minor` to `target_minor`, and the actual balance line beside it. **The vertical gap between the lines is the drift** — position and trajectory read in one glance, and the question actually being asked ("do these lines converge?") is answered geometrically rather than numerically. Beneath it, weekly bars coloured above/below baseline, so the weeks that did the damage are identifiable.

**Acceptance criteria:**

- Given committed expenses and stipend are entered, when the goal is set, then baseline weekly is computed and shown without requiring any logged transactions
- Given baseline would be negative, then the screen states plainly that the goal is not reachable on current income and shows the shortfall — this is the single most valuable output of the feature and must not be softened
- Given a week with overspend, when the next week begins, then allowance reflects the drift and the target amount is unchanged
- Given spend this week exceeds the weekly allowance, then remaining renders as a negative figure in red rather than clamping at zero
- Given an underspent week, when the next week begins, then the unspent amount raises the new allowance — it is never forfeited
- Given a transaction is logged, then the remaining-this-week figure updates without a page reload
- Given rent, a subscription, the food recharge or the flight posts, then the weekly allowance is **unchanged** — any movement indicates a committed item has leaked into drift
- Given a committed outflow reaches its due date, then it auto-posts with its commitment link set and does not appear in the Shortcut's category menu
- Given a split transaction's `my_share_minor` is edited after the fact, then drift and every past week recompute from the view with no migration or recalculation job
- Given a transaction is a `credit` with no `refund_of`, then it never affects drift (Splitwise settlements, stipend)
- Given a credit carries `refund_of`, then it nets against drift in the week the refund posted
- Given a week inside the horizon has zero transactions, then it appears in `v_goal_drift` with `spend_minor = 0` and contributes a full week of negative drift
- Given fewer than 7 days remain, then remaining budget is shown as an absolute rupee figure, not a weekly rate
- Given a balance reconciliation is performed, then the weekly allowance is unchanged (only the displayed balance and any overdue flags move) — a moving allowance indicates double-counting
- Given a recurring inflow is past due but the balance was reconciled after its due date, then no overdue flag is raised
- Given a recurring inflow is more than 5 days past due with no reconciliation since, then it is flagged and the allowance is recomputed as if it will not arrive
- Given a week with no logged transactions, then it counts as ₹0 spend and contributes negative drift — logging is committed to be complete, so a zero week is a real zero, not missing data. The week is flagged in the weekly bars so a genuine gap is still spottable.
- Given fewer than 2 complete weeks of data, then drift is shown as "insufficient data" rather than as a number

**Why reconciliation still matters despite complete manual logging:** the gap is not missed entries, it is transactions with no logging moment. Auto-debits and SIPs fire without any interaction. Bank fees, ATM charges, FX markup, GST lines. Card pre-authorisations that settle at a different amount than authorised — fuel pumps and hotels do this routinely. Refunds and reversals arriving weeks later. Split settlements landing long after the meal. And rounding: ₹450 logged against a ₹453 debit, across 200 transactions, is ~₹600 of invisible drift. Recurring rules cover the predictable half; monthly statement import (P3) catches the rest.

### P1.1 — Goal editing friction

The target is meant to resist casual revision. The mechanism is not obscurity — a buried menu takes thirty seconds to find, and being motivated to find it is precisely the failure state. Three mechanisms that hold:

- **Asymmetric friction.** Raising the target applies immediately. Only reductions and date extensions are gated. There is no reason to protect against ambition.
- **48-hour cooling-off on reductions.** The change is requested, recorded, and applies two days later. This defeats the actual failure mode: deciding at 11pm that ₹1.5L was always the real number.
- **Permanent, visible change log with a mandatory written reason.** "Lowered ₹1,80,000 → ₹3,00,000 on 3 Oct — reason: flight to Delhi" stays on the goal screen. This is the only mechanism here that survives, and therefore the only one that genuinely works.

Bury the entry point as well, but with clear eyes: direct Supabase table-editor access means any of this is a speed bump self-installed for benefit, not a lock.

**Acceptance criteria:**

- Given a request to lower the target, when no reason text is supplied, then the request is rejected
- Given a pending reduction, when the goal screen is viewed before `effective_at`, then the pending change and its countdown are shown
- Given a request to raise the target, then it applies immediately with no waiting period
- Given any applied change, then a row persists in `goal_changes` and renders in the history list

### P2 — Full dashboard

- Category breakdown for the current month
- 6-month trend
- Transaction list with search and edit
- Installable PWA — Home Screen icon, full screen, offline read via service worker
- Net worth chart from `asset_snapshots`

### P3 — Reconciliation

- CSV and PDF statement import with `external_id` dedupe
- Reconciliation view: statement rows unmatched against logged transactions
- Transfer pairing UI (select two legs, assign a `transfer_group_id`)

### P4 — Remaining planner

- Forecast calendar of upcoming recurring items
- Sinking funds
- Runway (months of survival at current run rate with zero income)
- Multiple concurrent goals (P1 assumes exactly one primary goal)
- Percentile-band projection (p25/p50/p75 of trailing discretionary spend), once ≥3 months of history exists to compute percentiles from

### P5 — Parked

- Natural-language input (`"480 lunch swiggy card"` → parsed)
- Dedicated forwarding inbox for bank alerts (a Gmail filter auto-forwards to a purpose-built address; the parser only ever authenticates against *that* mailbox, so blast radius is one inbox containing nothing but bank alerts). This is the upgrade path that preserves the privacy constraint, if manual logging fatigue sets in.
- Multi-currency

---

## 8. UI Direction

The PWA should read as native iOS, not as a website in a shell. Ranked by perceived-nativeness per unit of effort:

1. **`-apple-system, system-ui` typography** — resolves to SF Pro. Single strongest signal; Inter or Roboto reads as web instantly.
2. **iOS layout grammar** — bottom tab bar, large title collapsing to inline on scroll, grouped inset lists (rounded ~10px cards, hairline separators inset from the leading text edge, uppercase gray section headers).
3. **Safe areas** — `viewport-fit=cover` plus `env(safe-area-inset-*)`. Without it, content runs under the Dynamic Island and the home indicator.
4. **Suppress web chrome** — `-webkit-tap-highlight-color: transparent`, `-webkit-touch-callout: none`, `user-select: none` on navigation (never on amounts worth copying), `overscroll-behavior-y: contain`.
5. **Spring motion** — iOS animates with spring physics; CSS `ease-in-out` reads subtly wrong.
6. **Liquid Glass materials** — `backdrop-filter: blur(20px) saturate(180%)` over semi-transparent fills, to sit correctly alongside iOS 26.

Small ones that bite: inputs need `font-size: 16px` minimum or Safari zooms on focus; `inputmode="decimal"` gives the decimal keypad; `apple-touch-startup-image` per device size or every launch flashes white. SF Symbols are not licensed for web — use Lucide or Phosphor.

**Accepted losses:** no edge-swipe back gesture in standalone mode (nav must not need it — tab bar plus explicit back buttons); no reliable haptics; no widgets, Control Center controls, or Live Activities. Web Push does work for Home-Screen-installed PWAs, so budget alerts remain possible.

The app is a read-mostly dashboard with a Shortcut for input — scroll, tap, filter, one sheet. No drag-reorder, nothing that exposes where web falls down.

---

## 9. Success Metrics

| Metric | Target | When |
|---|---|---|
| Days with at least one logged transaction | ≥ 11 of 14 | End of validation period |
| Time from Action Button press to confirmation | < 10s | Measured during week 1 |
| Month-end gap between logged spend and statement total | < 10% | First reconciliation |
| Weekly backup commits landing without intervention | 4/4 | First month |
| Recurring cost | ₹0 | Ongoing |

The first row is the one that matters. Everything else is downstream of whether logging becomes automatic.

---

## 10. Open Questions

**Blocking — none remaining.** All P0 inputs resolved 25 Aug: current balance, stipend schedule, committed expenses, goal amount and date, accounts, categories — see §6A.

**Still to specify before handing to Claude Code (implementation appendix):**

1. `/ingest` request and response contract — field names, types, error shapes. The Edge Function and the Shortcut must agree; whichever is written second otherwise guesses.
2. Bearer token handling — storage, constant-time comparison, rotation.
3. Backup workflow — endpoint, auth, CSV shape, cron expression.
4. Frontend specifics — router, state management, styling approach beyond the iOS grammar in §8.
5. Migration mechanics — Supabase CLI migrations versus pasting into the SQL editor. Determines whether the schema is version-controlled.

**Non-blocking, resolve during implementation:**

3. Flight home date. Affects nothing in the total (it counts either side of 19 Dec) but is needed for the `planned_transactions` row and the burn-up line's shape.
4. Whether the Splitwise ₹6,464 actually lands before 19 Dec. If it slips, the baseline drops by ₹193/week.
5. Offline behaviour for the Shortcut. Shortcuts has no retry. Options: wrap the POST so failure appends the payload to an iCloud Drive file with a second shortcut to drain the queue, or accept the loss and re-log. Decide deliberately rather than discover it.
6. Whether the haptic trick (hidden `<input type="checkbox" switch>`) still fires on iOS 26. Five-minute test. Do not design around it.
7. Statement formats — which banks export CSV vs PDF only. Determines P3 parser effort.

---

## 11. Risks

| Risk | Severity | Mitigation |
|---|---|---|
| **Stipend missed entirely, or delayed past 19 Dec.** Four payments are 92% of inflow; one loss is ₹1,48,500 against a ₹1,28,046 discretionary budget | **Moderate** — severe if it happens, but unlikely and with wide tolerance | A *delay* only matters if it crosses the goal date. Tolerances: Aug 110 days, Sep 80, Oct 50, **Nov 30 → 19 days**. Employer history reported reliable to within 1–2 days, which consumes 11% of the tightest window; a 2-day slip on the first stipend still leaves ₹20,198 of cushion. The goal screen should flag any stipend more than 5 days overdue and recompute the allowance assuming it will not arrive. |
| Supabase free tier has no backups; paused projects are eventually deleted | **High** — this is a financial ledger | Weekly GitHub Actions export to a private repo, shipped in P0 |
| Logging habit doesn't stick | High | Two-week validation gate before any dashboard work; ≤4 taps; Action Button binding |
| Supabase pauses the project after 7 days of low activity | Low | Daily logging prevents it by construction. Backup cron is a second heartbeat. |
| Free-tier terms change | Medium | Static frontend and standard Postgres mean migration is a `pg_dump` and a redeploy, not a rewrite |
| Transfer double-counting | Medium | `is_transfer` + `transfer_group_id` in the schema from day one; all spend views filter on it |

---

## 12. Decision Log

Recorded so these don't get re-litigated.

| Decision | Alternatives considered | Why |
|---|---|---|
| Postgres over Google Sheets | Sheets + Apps Script + Looker Studio | Sheets has no integer money type, no constraints, no window functions, no idempotent import. Would have hit the wall inside a month on rolling-average queries. |
| No email parsing | Gmail API poller for bank alerts | `gmail.readonly` has no per-sender scope — reads the entire mailbox. Would have removed the most taps; cut anyway. |
| PWA over native iOS | SwiftUI + SwiftData + CloudKit | Xcode is macOS-only. Hard block, not a preference. |
| PWA over Scriptable | Scriptable (JS runtime, iCloud JSON store, widgets) | Last release Sept 2024, solo maintainer, crash reports on iOS 26. Wrong risk for daily financial logging. |
| Static build over server-rendered Next.js | Next.js App Router on Vercel | Server rendering couples the app to a Node host and forces a hosting decision. Static makes the host interchangeable. |
| Cloudflare Pages | Vercel, Netlify, GitHub Pages | Unlimited free bandwidth and requests; no build-credit ceiling. GitHub Pages eliminated for no header control and no serverless escape hatch. |
| Student Pack cloud credits unused | $200 DigitalOcean / $100 Azure for managed Postgres | Credits expire in a year, then it's pay or migrate a live ledger. A free tier plus a scripted backup outlasts a credit balance. |
| Net worth via manual value snapshots only | Full investment tracking with holdings and XIRR | Cut entirely, not deferred. Returns need per-instrument cashflows and NAV history from CAMS/KFintech and broker exports. A single manually-entered portfolio value is all net worth actually requires. |
| Reconciled balance anchor on `accounts` | Deriving balance purely from opening balance + all transactions | A derived balance is silently wrong forever after one missed log. An anchor that gets rewritten on each real-balance check caps the error at one period. |
| Projection output is a percentile band | Single projected figure | Recurring items are near-certain; discretionary run-rate dominates the error. A rupee-precise single number would be false precision on the one input that's actually uncertain. Deferred to P4 — needs 3 months of history to compute percentiles. |
| Goal solves for allowed spend rather than projecting from run rate | Forward projection from trailing discretionary median | Fixed stipend and known commitments mean only discretionary is unknown. Inverting the equation makes the feature work on day one with zero history, and produces a budget instead of a forecast. |
| Goal promoted P3 → P1; reverses "no UI for two weeks" | Holding all UI until the validation gate | The gate protected against building a dashboard nobody uses. A single read-only screen showing remaining allowance is small and probably *increases* logging adherence rather than competing with it. The gate still applies to the full dashboard at P2. |
| Weekly as the governing allowance unit | Daily; monthly | Discretionary spend has high day-to-day variance relative to its mean, so a daily target reads red while on plan and the signal gets ignored. A week spans one full behavioural cycle. Monthly is too slow to correct within the period. Daily shown as allowance÷7, advisory only. |
| Fixed baseline + cumulative drift, allowance recomputed | Rolling reallocation only (recompute allowance each week, no drift tracked) | Rolling-only silently absorbs bad weeks — the allowance decays quietly until it hits zero with no warning. Keeping a frozen baseline makes the damage legible; the rolling allowance still tells you what to do about it today. |
| Balance reconciliation instead of per-item confirmation | Confirm-on-arrival for each recurring item; auto-materialising expected rows on a cron | Typing in the real bank balance captures the stipend *and* every fee, rounding difference and auto-debit that was never logged — strictly more information for one action. Auto-materialising was rejected outright: it would assert money had arrived when it hadn't, defeating the overdue flag. Expected occurrences stay derived; only real money enters `transactions`. |
| Committed outflows auto-post; inflows never do | Auto-posting both; auto-posting neither | Asserting an inflow arrived when it hasn't overstates available money — dangerous. Asserting an outflow left when it hasn't understates it — conservative, and the safe direction for a savings goal. Auto-posting outflows also guarantees the commitment link is set, which is what keeps them out of drift. |
| Deviation moves allowance, not the target | Letting overspend reduce the goal | The goal is the commitment. Moving it on overspend makes it decorative. Consequences have to land on future allowance, where they are actionable. |
| Target set at ₹3,00,000; rent through 20 Dec and recharges through 13 Jan reserved | ₹1,75,000; ₹2,80,000; reserving January rent | The goal is a behavioural harness for the internship window, not funding for a purchase — so the number is chosen, not derived, and is legitimately negotiable *before* the harness starts. Reserving the post-goal recharges and December rent keeps ₹3,00,000 meaning ₹3,00,000; the lease ends in December so no January rent applies. Revised 25 Aug, pre-launch; every revision after go-live goes through `goal_changes`. |
| Unspent weekly allowance rolls forward | Envelope reset each Monday | Envelope resets punish underspending and remove any reason to bank a cheap week ahead of an expensive one. Roll-forward falls out of the drift identity for free. |
| Subscriptions not reserved past the goal date; rent and recharges are | Reserving all post-goal outflows; reserving none | Cancellability is the line. Rent and an expiring prepaid cycle are obligations; a streaming subscription is a decision that can be made on 20 December. |
| Burn-up chart (plan line vs actual balance) | Drift-over-time line chart | Burn-up encodes position and trajectory simultaneously, and renders the actual question — convergence by the target date — as a geometric one. |
| Cooling-off + mandatory reason + visible log, over burying the edit | Hidden menu path; typed-confirmation unlock | Obscurity fails against a motivated user, and being motivated is the failure state. Typed confirmation is theatre. A permanent change log with a written reason is the only mechanism that survives direct database access. |

---

## Appendix A. Implementation Specification

Everything in this appendix exists because leaving it unspecified means it gets decided differently in each session. The `/ingest` contract in particular is written by two components that must agree, and whichever is built second otherwise guesses at the first.

**Do the DDL first.** Before writing any application code, run §6 against the real Supabase project and report errors. The SQL has been parse-checked against the Postgres dialect only — that catches syntax, not semantics. Specifically unverified: `generate_series` with `lateral` inside a view definition, the `generated always as ... stored` column on `balance_reconciliations`, and the self-referencing `refund_of` foreign key. These fail at `create view` / `create table`, not at parse.

### A1. `/ingest` contract

Supabase Edge Function, Deno. `POST /functions/v1/ingest`.

**Request**

```
Authorization: Bearer <INGEST_TOKEN>
Content-Type: application/json
```

```jsonc
{
  "amount":      485.50,      // REQUIRED. Rupees, not paise. Number, > 0, max 2dp.
  "category":    "Lunch",     // REQUIRED. Must match categories.name exactly.
  "my_share":    200.00,      // optional. Rupees. Defaults to amount. Must be <= amount.
  "note":        "dosa",      // optional. Max 200 chars.
  "merchant":    "CTR",       // optional. Upserted into merchants by name.
  "occurred_at": "2026-08-25T13:04:00+05:30",  // optional. Defaults to now().
  "direction":   "debit",     // optional. "debit" | "credit". Defaults to "debit".
  "external_id": null         // optional. Set by statement import, never by the Shortcut.
}
```

**Rupees on the wire, paise in the database.** The Shortcut cannot do reliable integer arithmetic, so conversion happens server-side: `Math.round(amount * 100)`. Never `parseInt`, never client-side multiplication — `4.85 * 100` is `484.99999999999994` in IEEE-754 and truncates to ₹4.84.

**Response 200**

```jsonc
{ "ok": true, "id": "uuid", "amount_minor": 48550, "my_share_minor": 20000,
  "category": "Lunch", "occurred_at": "2026-08-25T13:04:00+05:30" }
```

Echo the stored values back. The Shortcut shows them in a notification, which is the only confirmation that the right number landed.

**Errors** — always JSON, never an HTML error page; the Shortcut cannot parse HTML.

| Status | `error` | When |
|---|---|---|
| 401 | `unauthorized` | Missing or wrong bearer token |
| 400 | `invalid_amount` | Missing, ≤ 0, non-numeric, or > 2dp |
| 400 | `unknown_category` | No `categories` row with that name — include the valid list in the response |
| 400 | `share_exceeds_amount` | `my_share > amount` |
| 409 | `duplicate` | `external_id` already exists for this account |
| 500 | `internal` | Anything else. Log the detail server-side, return a generic message. |

**Validation order matters:** token, then shape, then semantics. Never touch the database before the token check.

**Single-account resolution.** With one account, resolve `account_id` server-side by looking up `SBI Expense` rather than accepting it from the client. Removes a field from the Shortcut and a whole class of error.

### A2. Token handling

- Generate: `openssl rand -base64 32`. Store as the `INGEST_TOKEN` secret via `supabase secrets set`. Never in the repo, never in `.env` that gets committed.
- **Compare in constant time.** A naive `===` on a secret leaks length and prefix through timing. Use `crypto.subtle.timingSafeEqual` over encoded bytes, after checking lengths match.
- The Edge Function uses the **service role key** (server-side, from the environment) — the token authenticates the caller, the service key authorises the write.
- The Shortcut stores the token in plain text. That is accepted: it is inspectable by anyone holding the unlocked phone, which is the same threat model as the banking app already on it.
- Rotation: set a new secret, redeploy, update the Shortcut. No versioning scheme — with one client it is not worth the complexity.

### A3. Backup workflow

GitHub Actions, weekly, to a **private** repo (GitHub Pro via the Student Pack).

```yaml
name: backup
on:
  schedule:
    - cron: '0 20 * * 0'      # 01:30 IST Monday
  workflow_dispatch:           # keep — manual runs matter when debugging
jobs:
  export:
    runs-on: ubuntu-latest
    permissions: { contents: write }
    steps:
      - uses: actions/checkout@v4
      - name: Export
        env:
          SUPABASE_URL: ${{ secrets.SUPABASE_URL }}
          SERVICE_KEY:  ${{ secrets.SUPABASE_SERVICE_KEY }}
        run: ./scripts/export.sh
      - name: Commit
        run: |
          git config user.name  "backup-bot"
          git config user.email "backup@users.noreply.github.com"
          git add backups/
          git diff --staged --quiet || git commit -m "backup $(date -u +%F)"
          git push
```

Export one CSV per table into `backups/`, overwriting rather than appending — git history *is* the versioning, and appending would make every diff unreadable. Cover `transactions`, `accounts`, `categories`, `recurring_rules`, `planned_transactions`, `goals`, `goal_changes`, `balance_reconciliations`, `asset_snapshots`.

Use the service key against PostgREST directly (`?select=*` with `Accept: text/csv`); no separate export endpoint, nothing new to secure.

**`workflow_dispatch` is not optional** — a backup you cannot trigger by hand is a backup you cannot verify. Run it manually once on day one and confirm the CSVs are non-empty. An untested backup is not a backup.

### A4. Frontend

| Decision | Choice | Why |
|---|---|---|
| Build | Vite + React + TypeScript | Static output, host-agnostic per §5 |
| Router | React Router, hash-free | Cloudflare Pages needs a SPA fallback rule; set it up on day one |
| Server state | TanStack Query | Cache invalidation on mutation is the entire problem here |
| Client state | `useState` / `useReducer` | One user, few screens. Redux/Zustand would be ceremony. |
| Styling | Tailwind + CSS variables | Design tokens in §8 map to variables cleanly |
| Charts | Recharts | Burn-up is a `LineChart` with two series and a shaded band |
| Dates | `date-fns` with `date-fns-tz` | Every week boundary is IST — see §6. Do not use raw `Date`. |
| Auth | Supabase magic link | One user, no password to manage |
| PWA | `vite-plugin-pwa` | Generates manifest and service worker; still supply `apple-touch-startup-image` by hand |

**Never `localStorage` for financial data.** Session tokens only; Supabase is the source of truth.

Environment variables (`.env.local`, git-ignored):

```
VITE_SUPABASE_URL=
VITE_SUPABASE_ANON_KEY=      # publishable, safe in the bundle — RLS is the boundary
```

The service key must never appear in a `VITE_`-prefixed variable. Vite inlines every `VITE_*` value into the client bundle.

### A5. Migrations

Supabase CLI, not the SQL editor.

```
supabase init
supabase link --project-ref <ref>
supabase migration new initial_schema     # paste §6 DDL
supabase db push
```

The schema belongs in version control alongside the code. Pasting into the web editor leaves no history, no rollback, and no way to rebuild the project from the repo. One-off corrections during P0 are fine in the editor; anything structural becomes a migration file.

Seed data (§6A accounts, categories, recurring rules, planned transactions, the goal row) goes in `supabase/seed.sql` so the project is reproducible from a clean database.

### A6. Build order

Each step is a separate Claude Code session with a single objective. Do not hand over the whole appendix at once.

1. **Run the §6 DDL against Supabase. Report errors, fix, re-run.** Nothing else. This is where the unverified semantics surface.
2. Seed §6A data. Verify `v_account_balance` returns ₹46,085.32 and `v_goal_drift` returns 17 week rows with zero spend.
3. `/ingest` Edge Function per A1. Test with `curl` before touching the phone.
4. Build the Shortcut. Bind to the Action Button. Log one real expense.
5. Backup workflow per A3. Trigger manually, confirm non-empty CSVs.
6. **Stop. Log for two weeks** (§7 validation gate).
7. Only then: P1 goal screen.

Steps 1–5 are one evening. Step 6 is the one that determines whether any of this was worth building.
