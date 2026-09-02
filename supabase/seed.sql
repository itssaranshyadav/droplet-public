-- Reproducible from a clean database: supabase db reset runs this after migrations.
-- Amounts are paise. Every figure traces to PRD §6A.

-- ── Account ─────────────────────────────────────────────────────────────────
insert into accounts (name, type, opening_balance_minor, opening_balance_as_of)
values ('SBI Expense', 'bank', 2304266, timestamptz '2026-08-25 00:00:00+05:30');

-- ── Categories ──────────────────────────────────────────────────────────────
-- Two food categories, deliberately. "Dinner" is the prepaid plan and is committed;
-- "Food" is every other meal and is the discretionary lever. They are separate so the
-- largest discretionary line stays readable — merged, a 3,750 recharge and a 200 lunch
-- become the same number.
--
-- discretionary_allowed = false means the Shortcut cannot write it. It is an ingest
-- guard, not a classifier: commitment is still decided by the link columns. Travel is
-- allowed because the flight is committed by its planned_transaction_id while a weekend
-- trip in the same category is not.
insert into categories (name, kind, discretionary_allowed) values
  ('Rent',          'expense', false),
  ('Rentals',       'expense', false),
  ('Subscriptions', 'expense', false),
  ('Dinner',        'expense', false),
  ('Stipend',       'income',  false),
  -- Shortcut menu, in menu order. Seven entries, one screen, no scrolling.
  ('Food',          'expense', true),
  ('Commute',       'expense', true),
  ('Travel',        'expense', true),
  ('Groceries',     'expense', true),
  ('Shopping',      'expense', true),
  ('Health',        'expense', true),
  ('Misc',          'expense', true);

-- ── Recurring rules: fixed-day monthly items only ───────────────────────────
-- `until` is the last date a rule may post [0011]. Without it every rule ran forever:
-- the internship ends 19 Dec and the lease with it, but the poster would have kept
-- debiting rent and the dinner plan into 2027. Rent is the single rule that outlives
-- the goal date, by one day -- its 20 Dec charge is real and is part of the 18,477.00
-- reserved so the 1,40,000 target means 1,40,000 clear.
--
-- These cutoffs reproduce PRD 6A's own reconciliation exactly: rent 4x, food 3x, each
-- subscription 4x, Jio 4x, stipend 4x.
insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, day_of_month, next_due, until)
select v.name, a.id, c.id, v.amt, v.dir::txn_direction, 'monthly', v.dom, v.due, v.until
from accounts a, categories c, (values
  ('Rent',            1600000, 'debit',  20, date '2026-09-20', 'Rent',          date '2026-12-20'),
  ('Dinner plan',      375000, 'debit',  20, date '2026-09-20', 'Dinner',        date '2026-12-19'),
  ('Claude',           199900, 'debit',  18, date '2026-09-18', 'Subscriptions', date '2026-12-19'),
  ('Jio',               70700, 'debit',  16, date '2026-09-16', 'Subscriptions', date '2026-12-19'),
  ('Netflix',           19900, 'debit',   7, date '2026-09-07', 'Subscriptions', date '2026-12-19'),
  ('YouTube Premium',    8900, 'debit',   7, date '2026-09-07', 'Subscriptions', date '2026-12-19'),
  ('Spotify',            6900, 'debit',   8, date '2026-09-08', 'Subscriptions', date '2026-12-19')
) as v(name, amt, dir, dom, due, cat, until)
where a.name = 'SBI Expense' and c.name = v.cat;

-- Stipend: a credit rule, present so the overdue flag has something to key on.
-- It never auto-posts. post_due_commitments() filters direction = 'debit'.
insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, day_of_month, next_due, until)
select 'Stipend', a.id, c.id, 7425000, 'credit', 'monthly', 30, date '2026-08-31',
       date '2026-12-19'
from accounts a, categories c where a.name = 'SBI Expense' and c.name = 'Stipend';

-- ── Planned one-offs: everything the monthly cadence cannot express ─────────
-- Mobile #1/#2/#4 are irregular; #3 runs on ~28 days; RentoMojo falls on month end,
-- which day_of_month cannot represent because the last day moves between 28 and 31.
-- Rows dated after 19 Dec are reserved inside baseline_weekly_minor already; they are
-- listed so the balance stays correct through January, and they carry a commitment
-- link so they can never reach drift.
insert into planned_transactions (name, account_id, category_id, amount_minor,
                                  direction, expected_on, confidence)
select v.name, a.id, c.id, v.amt, 'debit', v.on_date, 'certain'
from accounts a, categories c, (values
  ('Flight home',     1000000, date '2026-12-17', 'Travel'),
  ('RentoMojo Aug',    150000, date '2026-08-31', 'Rentals'),
  ('RentoMojo Sep',    150000, date '2026-09-30', 'Rentals'),
  ('RentoMojo Oct',    150000, date '2026-10-31', 'Rentals'),
  ('RentoMojo Nov',    150000, date '2026-11-30', 'Rentals'),
  ('Mobile #3 Aug',      19900, date '2026-08-26', 'Subscriptions'),
  ('Mobile #3 Sep',      19900, date '2026-09-23', 'Subscriptions'),
  ('Mobile #3 Oct',      19900, date '2026-10-21', 'Subscriptions'),
  ('Mobile #3 Nov',      19900, date '2026-11-18', 'Subscriptions'),
  ('Mobile #3 Dec',      19900, date '2026-12-16', 'Subscriptions'),
  ('Mobile #3 Jan',      19900, date '2027-01-13', 'Subscriptions'),
  ('Mobile #4 Sep',      97900, date '2026-09-30', 'Subscriptions'),
  ('Mobile #4 Dec',      97900, date '2026-12-23', 'Subscriptions'),
  ('Mobile #2 Oct',      85900, date '2026-10-17', 'Subscriptions'),
  ('Mobile #2 Jan',      85900, date '2027-01-09', 'Subscriptions'),
  ('Mobile #1 Oct',      44000, date '2026-10-04', 'Subscriptions'),
  ('Mobile #1 Dec',      44000, date '2026-12-23', 'Subscriptions')
) as v(name, amt, on_date, cat)
where a.name = 'SBI Expense' and c.name = v.cat;

-- ── Goal ────────────────────────────────────────────────────────────────────
-- baseline_weekly_minor is frozen between logged goal_changes rows. Nothing but such a
-- row rewrites it. Derivation, from PRD §6A with the 28 Aug target change applied:
--   available   3,23,274.66  (23,042.66 opening + 3,232.00 receivable + 4 x 74,250.00)
--   committed  -1,09,252.00
--   target     -1,40,000.00
--   ---------------------
--   discretionary 74,022.66  over 117 days = 632.67/day = 4,428.71/week
--
-- The seed carries the CURRENT goal, not the creation-day one, so a db reset reproduces
-- the running product. The goal_changes row below is seeded with it because the pair is
-- the state: the target alone does not explain a baseline that no longer matches PRD §6A
-- arithmetic, and a rebuild that dropped the history would look like an unexplained
-- edit. Original values were 15000000 / 383042.
insert into goals (name, target_minor, target_date, is_primary,
                   start_date, start_balance_minor, baseline_weekly_minor)
values ('Internship savings', 14000000, date '2026-12-19', true,
        date '2026-08-25', 2304266, 442871);

insert into goal_changes (goal_id, old_target_minor, new_target_minor,
                          old_target_date, new_target_date,
                          old_baseline_weekly_minor, new_baseline_weekly_minor,
                          reason, effective_at, applied)
select g.id, 15000000, 14000000, g.target_date, g.target_date, 383042, 442871,
       'Target lowered from 1,50,000 to 1,40,000; the 10,000 released is returned '
         || 'to discretionary spend rather than banked, so the baseline rises with it',
       timestamptz '2026-08-28 04:03:29+05:30', true
from goals g where g.is_primary;
