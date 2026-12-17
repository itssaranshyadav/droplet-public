# Droplet 💧

## Why I Made This

I was spending money like caveman discovering fire. No system, no plan, just "ooga booga buy meghana biryani." My account was screaming.

So I built Droplet, a way to track where money goes and make sure I don't go broke before the end of the month and also save a certain amount by end of my intern, you know, first time money shenanigans :-)

## How I Made It

**The Simple Version:**
- iPhone Shortcut on the Action Button: pay and log in one go (type the amount and category, the expense is saved, then Google Pay opens to scan the QR)
- Backend (Postgres + Supabase): Stores money numbers, does math
- React Web App (I didn't mac at that time, Xcode requires mac only): Shows me how much of a usual week I have left

**The Complicated Version:**
- 48 database migrations (turns out keeping check on money is hard while trying to figure out BLR)
- Database regression assertions and automated frontend checks (to make sure math doesn't lie)
- Splits bills with friends (because real life is messy, and it's complicated when you have 15 of them, and you keep on making new friends)
- Auto-posts rent every month (so I don't "forget" it exists, and why do it yourself, full on automation)

## What It Does

1. **You spend money** → Press the Action Button, pick GPay, type the amount, scan the QR in Google Pay and enter your PIN. Logged.
2. **System calculates** → What does a usual week cost me? (recent weeks count more)
3. **Shows you a number** → ₹X of a usual week left
4. **You decide** → Coffee today or coffee tomorrow?

## The Stack

- **Frontend**: React (runs on web)
- **Backend**: PostgreSQL + Supabase (database does the hard math, google sheets are for children)
- **Mobile**: iPhone Shortcut + Google Pay (UPI). **iOS only.**
- **Magic**: pg_cron inside database (rent posts itself)

## Why It's Not Simple

Money is dumb simple until it isn't. Then you hit:
- Friend splits you dinner but pays next week
- Rent is committed, coffee is discretionary  
- What counts as "spent"?
- Does overspending this week ruin next week?

So the code got 48 migrations and regression checks to handle that. But the app stays dumb-simple: log, check balance, done.

## iOS only

Droplet is built for one iPhone. Logging goes through an iOS Shortcut on the Action Button, and the app is a PWA added to the Home Screen. Nothing here targets Android.

## The Pay Shortcut

My bank sends no email and no reliable SMS for UPI payments, and iOS won't let a Shortcut read Google Pay's notifications, so nothing can be read after paying. So logging happens just before paying instead. Press the Action Button and pick from one list:

- **Scan QR**: scan, type the amount (pre-filled if the shop's QR has one), pick a category (the payee's last one is on top). Droplet saves it and opens Google Pay with the payee and amount filled in. You enter your PIN.
- **Without QR**: saves it and opens Google Pay to pick the person.
- **Log**: for payments inside Zomato, Swiggy and the like. Saves it as money out of the bank, opens nothing.
- **Log on Splitwise**: for a bill someone else paid. Saves your share without touching the bank balance; what you're owed falls by it.

The server does the thinking (QR parsing, the Google Pay link, learned categories), so the Shortcut stays about 26 lines. Shortcuts can't be installed from a file without a Mac, so it's built by hand: step by step in `docs/ingest-contract.md`. A payment cancelled in Google Pay leaves a row to delete, because Google Pay doesn't tell the Shortcut.

## Current logic

The public code includes the Today screen (what's left of a usual week, day by day), Insights (a forecast card for what the bank will hold on any date, weeks and months, the ledger), a wallet of balances behind a pull-down (bank, savings, Splitwise), transfers to savings, repeating scheduled items, commitment pots, editable scheduled payments, shared committed expenses, payment deletion and cancellation, last-working-day income schedules, server-stamped Splitwise readings, and the pay-and-log endpoints. The old savings goal is gone from the screens; its tables stay for history.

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

The ingest Edge Function writes to the account whose `role` is `spending` (the seed's `Demo bank`). Set its `ALLOWED_ORIGINS` secret to a comma-separated list of your own app origins, and `INGEST_TOKEN` to a long random secret that only your Shortcut holds. `INGEST_URL` and `INGEST_TEST_ORIGIN` point the optional ingest integration test at your own test project.
