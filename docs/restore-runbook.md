# Restore runbook

What to do when data is lost. Written to be followed at 2am by someone who did not
write it, which means every step is a command rather than an instruction to work
something out.

**Recovery point objective: 24 hours.** The backup runs once a day at 20:00 UTC and the
free tier has no point-in-time recovery, so the worst case is losing everything logged
since the last successful run. Check `backups/` on GitHub for the most recent
`backup YYYY-MM-DD` commit before starting — that is the state you are restoring to.

---

## What the backup contains

`scripts/export.sh` writes sixteen CSVs, one per table, into `backups/`. That is all of
the data and none of the structure:

| In the backup | Not in the backup | Where it actually lives |
|---|---|---|
| All twelve tables' rows | Schema, views, functions, triggers, RLS | `supabase/migrations/` |
| `_cron_health.csv` (scheduler liveness) | The pg_cron schedule itself | `0003_autopost.sql` |
| — | `auth.users` — your login | Nowhere. Recreate it. |
| — | `INGEST_TOKEN`, service key, Cloudflare token | Supabase dashboard, GitHub secrets |

The consequence: **CSVs alone cannot rebuild the project.** They are the data half of a
two-part restore, and the migrations are the other half. Anyone who finds only the CSVs
and assumes they are a backup will be wrong.

Two structural details that matter when loading:

- `balance_reconciliations.delta_minor` is a generated column. It cannot be written to,
  so it must be excluded from any insert.
- `transactions.refund_of` references `transactions` and the constraint is **not**
  deferrable. A straight bulk load fails whenever a refund is inserted before the row
  it refunds. The fix is a two-pass load, below.

---

> Public-copy note: keep backup CSVs private. The export and restore test now cover committed_amount_changes and transaction_adjustments as well. Since migration 0040, transaction_adjustments has no transaction foreign key; it can be loaded independently of transactions. Configure a separate project in .env.local; this repository has no production deploy or backup workflow.

## Scenario A — a few rows deleted by mistake

The common case, and the one that does not need a rebuild. The table still exists; some
rows are gone.

1. Find them in the CSV. `backups/transactions.csv` is plain text and the id is the
   first column.
2. Reinsert through the Supabase SQL editor, quoting the values from the CSV row.
   Include the id, so anything that referenced it still resolves.
3. Confirm the ledger reconciles:

```sql
select (select count(*) from transactions) as txns,
       (select balance_minor from v_account_balance) as balance,
       (discretionary_spent_minor - (select sum(spend_minor) from v_discretionary_weekly))
         as must_be_zero
from v_goal_projection;
```

`must_be_zero` is the invariant that catches a half-finished restore: the projection and
the weekly view read the same rows through different paths, so any disagreement means
something is missing.

---

## Scenario B — full rebuild into a fresh project

The project is gone, paused past recovery, or corrupted beyond a row-level fix.

**This sequence has never been executed end to end.** The CSV-to-schema fidelity is
tested every time you run `scripts/restore-test.mjs`, and that test is real — it clones
the production table definitions, loads the CSVs into them, and validates all seventeen
foreign keys against the result. What is untested is the project-level plumbing in steps
1 and 6 onward. Expect to think, not just paste.

### 1. Create the project

Supabase dashboard, new project, same region (`ap-south-1`). Note the new project ref —
use it in your own local environment and Shortcut configuration.

```bash
npx supabase link --project-ref <new-ref>
```

### 2. Rebuild the structure

```bash
npx supabase db push
```

This replays `0001` through `0010`, which creates the extensions (`pgcrypto`,
`pg_cron`), the enums, all twelve tables, every view, the triggers, RLS with one policy
per table, the auto-poster, and the pg_cron schedule. Confirm:

```sql
select (select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind = 'r' and c.relrowsecurity) as rls_tables,
       (select count(*) from pg_class where relkind = 'v'
        and relnamespace = 'public'::regnamespace) as views,
       (select count(*) from cron.job) as cron_jobs;
```

Expect `rls_tables = 12`, `views = 11`, `cron_jobs = 1`. A zero in `cron_jobs` means
pg_cron did not install; enable the extension in the dashboard and re-run `0003`.

### 3. Load the data

Two things to know before pasting any of this.

**`\copy` matches columns by position, not by header.** `with (format csv, header)`
skips the header line, it does not read it. The export happens to emit columns in table
order, so a plain `\copy` works today — but confirm it still does before trusting a
restore, for each file you load:

```
head -1 backups/accounts.csv
```

against

```sql
select string_agg(column_name, ',' order by ordinal_position)
from information_schema.columns
where table_schema = 'public' and table_name = 'accounts';
```

If they ever diverge, list the columns explicitly in the `\copy` instead.

**Several CSVs can be legitimately empty.** `budgets` and `balance_reconciliations`
often hold no rows, and neither does `merchants` until the pay-and-log Shortcut [0048]
has learned a payee. PostgREST returns a bare CRLF for
an empty result — no header, no data. `\copy` on one of those does nothing useful and
may error. Check before loading and skip the empty ones:

```
for f in backups/*.csv; do printf '%5s  %s\n' "$(wc -c < "$f")" "$f"; done | sort -n
```

**Two bytes means no rows** — that bare CRLF and nothing else. Do not count lines
instead: these files have no trailing newline, so `wc -l` reports `1` for a populated
single-row file *and* for an empty one, and you would skip real data. Size is the only
reliable signal. As of writing, exactly three files are at 2 bytes and every other one
holds rows.

Order matters — parents before children. Using `psql` with the connection string from
the dashboard:

```
\copy public.accounts             from 'backups/accounts.csv'             with (format csv, header)
\copy public.categories           from 'backups/categories.csv'           with (format csv, header)
\copy public.merchants            from 'backups/merchants.csv'            with (format csv, header)
\copy public.assets               from 'backups/assets.csv'               with (format csv, header)
\copy public.asset_snapshots      from 'backups/asset_snapshots.csv'      with (format csv, header)
\copy public.recurring_rules      from 'backups/recurring_rules.csv'      with (format csv, header)
\copy public.planned_series       from 'backups/planned_series.csv'       with (format csv, header)
\copy public.planned_transactions from 'backups/planned_transactions.csv' with (format csv, header)
\copy public.goals                from 'backups/goals.csv'                with (format csv, header)
\copy public.goal_changes         from 'backups/goal_changes.csv'         with (format csv, header)
\copy public.committed_amount_changes from 'backups/committed_amount_changes.csv' with (format csv, header)
\copy public.budgets              from 'backups/budgets.csv'              with (format csv, header)
\copy public.transaction_adjustments from 'backups/transaction_adjustments.csv' with (format csv, header)
```

`balance_reconciliations` needs its generated column excluded:

```
\copy public.balance_reconciliations (id, account_id, as_of, actual_minor, derived_minor, note) from 'backups/balance_reconciliations.csv' with (format csv, header)
```

`transactions` needs two passes, because a refund may appear in the file before the row
it refunds and `txn_refund_fk` is not deferrable. Load into a staging table, insert with
the self-reference blanked, then fill it in:

```sql
create temp table t_stage (like public.transactions including defaults);
alter table t_stage drop constraint if exists t_stage_pkey;
```

```
\copy t_stage from 'backups/transactions.csv' with (format csv, header)
```

```sql
-- Pass 1: everything except the self-reference.
insert into public.transactions
  select * from t_stage
  on conflict (id) do nothing;
-- If pass 1 fails on txn_refund_fk, blank it and repeat:
--   update t_stage set refund_of = null;  then rerun the insert, then pass 2.

-- Pass 2: restore the links the CSV recorded.
update public.transactions t
set refund_of = s.refund_of
from t_stage s
where t.id = s.id and s.refund_of is not null;
```

Then verify every count against the CSVs:

```sql
select 'transactions' t, count(*) from transactions
union all select 'categories', count(*) from categories
union all select 'recurring_rules', count(*) from recurring_rules
union all select 'planned_series', count(*) from planned_series
union all select 'planned_transactions', count(*) from planned_transactions
union all select 'goals', count(*) from goals
union all select 'goal_changes', count(*) from goal_changes;
```

### 4. Prove the restore

```bash
node scripts/restore-test.mjs > restore.sql
```

```bash
npx supabase db query --linked -f restore.sql
```

Every `ROWS` line must say `ok` and the foreign key line must read
`all 17 constraints validated`. Then run the regression suite against the rebuilt
database — it is the thing that proves the *views* survived, not just the rows:

```bash
npx supabase db query --linked -f supabase/tests/regression.sql
```

Every line must start `PASS`. It rolls back, so it is safe to run against live.

### 5. Check the goal survived

```sql
select name, target_minor, baseline_weekly_minor, start_date, target_date
from goals where is_primary;
```

Against the state at the time of writing: `Internship savings`, `28000000`, `885742`,
`2026-08-25`, `2026-12-19`. If the baseline is wrong, every allowance the app shows will
be wrong, and nothing else will complain — `goal_changes` is the audit trail that says
what it should be.

### 6. Restore the secrets

None of these are in the backup. Each has to be set again by hand.

| Secret | Where | Notes |
|---|---|---|
| `INGEST_TOKEN` | Supabase → Settings → Edge Functions | Generate fresh; do not reuse |
| `SUPABASE_URL` | GitHub → repo → Secrets → Actions | New project URL |
| `SUPABASE_SERVICE_KEY` | GitHub → repo → Secrets → Actions | New project service key |
| `CLOUDFLARE_API_TOKEN` | GitHub → repo → Secrets → Actions | Unchanged unless also lost |

Generate a new ingest token:

```bash
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b)
```

### 7. Redeploy the function and the site

```bash
npx supabase functions deploy ingest
```

Configure your own publishable key and project URL in `.env.local`. If your private deployment workflow uses them, update it as well; that private workflow
triggers the deploy.

### 8. Recreate your login

`auth.users` is not in the backup. Supabase dashboard → Authentication → Add user, with
the same email so nothing has to change in the app. Password auth, so no email template
is involved.

### 9. Update the iPhone Shortcut

New project means a new function URL and the new `INGEST_TOKEN`. Edit the
`Get Contents of URL` action: the URL host, and the `Authorization: Bearer <token>`
header. Log one real expense and confirm it appears.

---

## Verify the whole thing end to end

These three need no token:

```bash
npx supabase db query --linked -f supabase/tests/regression.sql
```

```bash
node scripts/totals-test.mjs
```

```bash
node scripts/ingest-date-test.mjs
```

Then with the token, which writes real rows and prints their ids for deletion:

```bash
$env:INGEST_TOKEN = Read-Host "INGEST_TOKEN"; node scripts/ingest-test.mjs
```

Finally open the app. Two screens between them touch every table the backup carries:

* **Plan → Position.** Net worth is bank plus Splitwise. Bank is derived from `accounts`
  and every row in `transactions`, so a short restore shows here first.
* **Insights → Yours vs committed.** This splits the same spend by the link columns, so
  it is the check that `recurring_rules` and `planned_transactions` came back with their
  **ids** intact and still joined to their transactions — not merely with their row
  counts intact, which is all step 3 can tell you.

The one-number version of this used to be the Me tab's Landing card, which summed bank,
Splitwise, stipends to come and commitments to post into a projected balance. Both the
tab and the card are gone: the figure read about ₹36,954 high against a target measured
after bills that fall days past the goal date, so it looked like slack that was already
owed. `v_goal_projection` still computes it. If you want that single reconciling total
during a restore, ask the database for it directly:

```sql
select cash_minor, splitwise_minor,
       income_remaining_minor, income_remaining_count,
       committed_remaining_minor, committed_remaining_count,
       projected_landing_minor
from v_goal_projection;
```

A zero in either `*_count` means the schedule tables restored but are not firing — rules
left `is_active = false`, or `until` dates that landed in the past. Step 3's row counts
cannot see either.

---

## Keeping the backup worth having

**Monthly, five minutes.** Prove the backup still restores:

```bash
node scripts/restore-test.mjs > restore.sql
```

```bash
npx supabase db query --linked -f restore.sql
```

An untested backup is not a backup. This is the only step in this document that is worth
doing before you need it.

**Daily, ten seconds.** Look for the `backup YYYY-MM-DD` commit on GitHub. If it is
missing, force one: Actions → backup → Run workflow. The scheduled run is best-effort
and has landed as much as 2h33m late, so absence before about 05:00 IST means nothing.

**Watch `_cron_health.csv` in the backup diff.** It is the auto-poster's pulse. If it
stops changing week to week, pg_cron has stopped and committed spend is silently no
longer posting — which does not error anywhere, it just quietly stops reducing your
balance.

---

## Known weakness

The backups live in the same repository as the code. One lost repository takes both.
Moving them to a second destination is the single change that would most improve this
document's odds of ever being useful.
