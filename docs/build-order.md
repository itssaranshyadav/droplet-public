> Historical design notes. Current implementation: [LLM.md](../LLM.md). The current seed uses independent synthetic figures, so the older worked amounts below are not seed expectations.

# Build order

One session per step, one objective each. Do not hand over the whole repo at once —
point at the files named in the step. Every step has an exit test; if the test does not
pass, the step is not done.

---

## 0. Project setup

```
supabase init
supabase link --project-ref <ref>
```

Enable `pg_cron` in the Supabase dashboard under Database → Extensions before step 1.
Confirm it is available on the free plan rather than assuming — the auto-poster in
step 5 depends on it and there is no fallback in this repo.

The schema belongs in version control. Pasting into the web SQL editor leaves no
history, no rollback and no way to rebuild the project from the repo. One-off
corrections during P0 are fine in the editor; anything structural becomes a migration.

---

## 1. Schema

Run `supabase/migrations/0001_initial_schema.sql` and `0002_rls.sql`.

**Exit test:** both verification queries at the foot of `0002_rls.sql` return zero rows.
The second one is the important one — it proves every view carries
`security_invoker = true`. Without it the anon key reads balance, drift and net worth
straight through RLS.

Nothing else this session. This is where unverified semantics surface.

---

## 2. Seed

Run `supabase/seed.sql`, then `supabase/tests/regression.sql`.

**Exit test:** every line of the regression suite prints PASS, and

```sql
select balance_minor from v_account_balance;   -- 4608532
select remaining_days, days_in_week, allowance_this_week_minor from v_goal_state;
                                               -- 117, 6, 328322
```

The regression suite rolls back, so it is safe to re-run after any schema change. Run
it after every migration from here on.

---

## 3. Ingest function

Build to `docs/ingest-contract.md`. Test with `curl` before touching the phone.

**Exit test:** a valid POST inserts a row with `source = 'shortcut'`; a wrong token
returns 401 and writes nothing; `{"amount": 100, "category": "Rent"}` returns 400
`committed_category` rather than a 500 from the trigger.

---

## 4. Shortcut

Built on the phone, not in this repo. Bind to the Action Button, log one real expense,
confirm the notification echoes the right number.

**Exit test:** the row appears in the Supabase table editor with the amount you typed.
Also decide the offline behaviour here rather than discovering it later.

---

## 5. Auto-poster

Run `supabase/migrations/0003_autopost.sql`.

**Exit test:**

```sql
select * from post_due_commitments(date '2026-09-21');   -- 9 rows, 2451200 paise
select spend_minor from v_discretionary_weekly
 where week_start between '2026-08-24' and '2026-09-21'; -- all zero
```

Nine committed items post and none of them touch drift. If any week shows non-zero
spend, a commitment link is not being set and the allowance is about to be wrong by
the amount of your rent.

Then `select cron.schedule(...)` and confirm a row lands in `cron.job_run_details`.

---

## 6. Backup

`scripts/export.sh` plus `.github/workflows/backup.yml`. Set `SUPABASE_URL` and
`SUPABASE_SERVICE_KEY` as repository secrets. The target repo must be **private**.

**Exit test:** trigger `workflow_dispatch` by hand and confirm twelve non-empty CSVs
land in `backups/`. An untested backup is not a backup, and the free tier has no
point-in-time recovery to fall back on.

---

## 7. Goal screen

Read-only, one query: `select * from v_goal_state`.

The headline: `remaining_this_week = allowance_this_week_minor − spent_this_week_minor`,
rendered as *"₹1,847 left this week · 3 days to go · ₹616/day"*. Green while positive,
red once negative — going negative mid-week is legitimate and must display honestly
rather than clamping at zero, because the overspend is real and lands on next week's
allowance.

Do not reimplement the allowance identity in the client. It is in the view.

Three things this stack gets wrong by default:

- An RLS-blocked read returns an empty array, not an error. The UI must distinguish
  "no data" from "not authorised" or the wrong layer gets debugged.
- Supabase magic-link auth opens the link in Safari, not the installed PWA. Handle the
  redirect explicitly or the session never reaches the Home Screen app.
- `date-fns-tz` on the client must use the same IST boundary as the SQL, or the
  client's "days left in week" disagrees with the server's week bucket at 05:30.

**Exit test:** the acceptance criteria in PRD §7 — in particular, posting rent must
leave the allowance completely unchanged.
