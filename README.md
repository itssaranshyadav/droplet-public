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
- 24 database migrations (turns out keeping check on money is hard while trying to figure out BLR)
- 73 regression tests (to make sure math doesn't lie)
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

So the code got 24 migrations and 73 tests to handle that. But the app stays dumb-simple: log, check balance, done.

## Setup

```bash
npm install
npm run dev
```

Needs Supabase. See `docs/` for how.

## Files Worth Reading

- `supabase/migrations/` — How I evolved the schema as I understood the problem
- `supabase/tests/regression.sql` — How I proved it works
- `LLM.md` — Why I made weird decisions
- `docs/PRD.md` — The full story

## License

MIT
