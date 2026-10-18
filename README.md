# Droplet 💧

## Why I Made This

I was spending money like caveman discovering fire. No system, no plan, just "ooga booga buy meghana biryani." My account was screaming.

So I built Droplet, a way to track where money goes and make sure I don't go broke before the end of the month and also save a certain amount by end of my intern, you know, first time money shenanigans :-)

## How I Made It

**The Simple Version:**
- iPhone Shortcut: Log expense in 10 seconds (no time to think, just tap)
- Backend (Postgres + Supabase): Stores money numbers, does math
- React Web App (I didn't mac at that time, Xcode requires mac only): Shows me how much I can still spend this week

**The Complicated Version:**
- 42 database migrations (turns out keeping check on money is hard while trying to figure out BLR)
- Database regression assertions and automated frontend checks (to make sure math doesn't lie)
- Splits bills with friends (because real life is messy, and it's complicated when you have 15 of them, and you keep on making new friends)
- Auto-posts rent every month (so I don't "forget" it exists, and why do it yourself, full on automation)

## What It Does

1. **You spend money** → Log it from phone (takes 5 seconds)
2. **System calculates** → How much allowance left this week?
3. **Shows you a number** → This week you can spend ₹X
4. **You decide** → Coffee today or coffee tomorrow?

## The Stack

- **Frontend**: React (runs on web)
- **Backend**: PostgreSQL + Supabase (database does the hard math, google sheets are for children)
- **Mobile**: iPhone Shortcut (10 seconds, no friction)
- **Magic**: pg_cron inside database (rent posts itself)

## Why It's Not Simple

Money is dumb simple until it isn't. Then you hit:
- Friend splits you dinner but pays next week
- Rent is committed, coffee is discretionary  
- What counts as "spent"?
- Does overspending this week ruin next week?

So the code got 42 migrations and regression checks to handle that. But the app stays dumb-simple: log, check balance, done.

## Current logic

The public code includes the current Today and Insights screens, commitment pots, editable scheduled payments, shared committed expenses, payment deletion and cancellation, last-working-day income schedules, bank projections, and server-stamped Splitwise readings.

This is a public reference copy. Seed data and preview transactions are synthetic. Bring your own Supabase project; production credentials, backups, personal exports, and deployment settings stay private.

## Setup

```bash
npm ci
cp .env.example .env.local
# Fill in your own Supabase URL and publishable key.
npm run dev
```

Needs Supabase. Apply every migration before loading the synthetic seed. Income schedule and shared-payment flags are configured in the public seed instead of personal migration backfills. Never connect this public copy to a private ledger for testing.

The local preview needs no session: open `/preview.html?tab=today&data=full` on the dev server. Its data is deliberately separate from the seed.

`npm run build` checks types and produces the app. CI also runs the totals, ingest-date, timestamp-offset, reading-clock, and accessibility suites. The SQL suite in `supabase/tests/regression.sql` runs against a disposable database with the synthetic seed; it is not part of CI. Its fixed calendar fixtures require the seed horizon to be active; the suite checks this before running.

See `LLM.md` for the current behavior and `docs/` for the earlier design.

## Files Worth Reading

- `supabase/migrations/` — How I evolved the schema as I understood the problem
- `supabase/tests/regression.sql` — How I proved it works
- `LLM.md` — Why I made weird decisions
- `docs/PRD.md` — The full story

## License

MIT

The ingest Edge Function defaults to the synthetic `Demo bank` account. Set its `ACCOUNT_NAME` environment variable when choosing another account, and set `ALLOWED_ORIGINS` to a comma-separated list of your own app origins. `INGEST_TEST_ORIGIN` selects the origin exercised by the optional ingest integration test.
