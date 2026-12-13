-- Public demonstration data. All amounts are independently invented integer paise.
-- Reset only a disposable local project: supabase db reset.

-- The spending account [0043]. Savings, the other role, is created by the migration.
insert into accounts (name, type, role, opening_balance_minor, opening_balance_as_of)
values ('Demo bank', 'bank', 'spending', 6200000, timestamptz '2026-08-25 00:00:00+05:30');

-- The weekly forecast counts from the first Monday the example ledger covers [0043].
update forecast_settings set starts_on = date '2026-08-31';

-- Permissions guard logging; commitment is determined by link columns.
insert into categories (name, kind, discretionary_allowed) values
  ('Rent', 'expense', false), ('Rentals', 'expense', false),
  ('Subscriptions', 'expense', false), ('Dinner', 'expense', false),
  ('Stipend', 'income', false), ('Food', 'expense', true),
  ('Commute', 'expense', true), ('Travel', 'expense', true),
  ('Groceries', 'expense', true), ('Shopping', 'expense', true),
  ('Health', 'expense', true), ('Misc', 'expense', true);

insert into assets (name, type) values ('Splitwise', 'receivable');
insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
select id, date '2026-08-25', 210000, 210000,
       timestamptz '2026-08-25 00:00:00+05:30'
from assets where name = 'Splitwise';

-- The retired dinner rule demonstrates transition to a pot. A cancelled service
-- has an inclusive cutoff before its next occurrence, so it cannot post again.
insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, day_of_month, next_due, until, is_active)
select v.name, a.id, c.id, v.amt, 'debit', 'monthly', v.dom, v.due, v.until, v.active
from accounts a, categories c, (values
  ('Rent',             1800000, 20, date '2026-09-20', 'Rent',          date '2026-12-20', true),
  ('Dinner plan',       300000, 20, date '2026-09-20', 'Dinner',        date '2026-09-19', false),
  ('Writing tools',     175000, 18, date '2026-09-18', 'Subscriptions', date '2026-12-19', true),
  ('Phone plan',         62500, 16, date '2026-09-16', 'Subscriptions', date '2026-12-19', true),
  ('Cancelled service',  25000,  7, date '2026-09-07', 'Subscriptions', date '2026-09-06', false),
  ('Video service',       9900,  7, date '2026-09-07', 'Subscriptions', date '2026-12-19', true),
  ('Music service',       5900,  8, date '2026-09-08', 'Subscriptions', date '2026-12-19', true)
) as v(name, amt, dom, due, cat, until, active)
where a.name = 'Demo bank' and c.name = v.cat;

-- Income is recorded when received; its monthly date maps to the last weekday.
-- The example time is unrelated to any real payroll.
insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, day_of_month, next_due, until, pay_rule, expected_time)
select 'Stipend', a.id, c.id, 4800000, 'credit', 'monthly', 30, date '2026-08-31',
       date '2026-12-19', 'last_working_day', time '09:00'
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Stipend';

-- Scheduled items post by hand. A flag controls which offer payment via Splitwise.
insert into planned_transactions (name, account_id, category_id, amount_minor,
                                  direction, expected_on, confidence, splitwise_payable)
select v.name, a.id, c.id, v.amt, 'debit', v.due, 'certain', v.shareable
from accounts a, categories c, (values
  ('Flight home',       850000, date '2026-12-17', 'Travel',        false),
  ('Shared rental Aug', 185000, date '2026-08-31', 'Rentals',       true),
  ('Shared rental Sep', 185000, date '2026-09-30', 'Rentals',       true),
  ('Shared rental Oct', 185000, date '2026-10-31', 'Rentals',       true),
  ('Shared rental Nov', 185000, date '2026-11-30', 'Rentals',       true),
  ('Mobile #3 Aug',      28000, date '2026-08-26', 'Subscriptions', false),
  ('Mobile #3 Sep',      28000, date '2026-09-23', 'Subscriptions', false),
  ('Mobile #3 Oct',      28000, date '2026-10-21', 'Subscriptions', false),
  ('Mobile #3 Nov',      28000, date '2026-11-18', 'Subscriptions', false),
  ('Mobile #3 Dec',      28000, date '2026-12-16', 'Subscriptions', false),
  ('Mobile #3 Jan',      28000, date '2027-01-13', 'Subscriptions', false),
  ('Mobile #4 Sep',      71000, date '2026-09-30', 'Subscriptions', false),
  ('Mobile #4 Dec',      71000, date '2026-12-23', 'Subscriptions', false),
  ('Mobile #2 Oct',      56000, date '2026-10-17', 'Subscriptions', false),
  ('Mobile #2 Jan',      56000, date '2027-01-09', 'Subscriptions', false),
  ('Mobile #1 Oct',      36000, date '2026-10-04', 'Subscriptions', false),
  ('Mobile #1 Dec',      36000, date '2026-12-23', 'Subscriptions', false)
) as v(name, amt, due, cat, shareable)
where a.name = 'Demo bank' and c.name = v.cat;

insert into planned_transactions (name, account_id, category_id, amount_minor,
                                  direction, expected_on, confidence, is_pot, splitwise_payable)
select 'Dinner pot', a.id, c.id, 900000, 'debit', date '2026-12-19', 'certain', true, true
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Dinner';

-- Derive the baseline from example rows. Bills past the horizon do not enter it.
with horizon as (
  select date '2026-08-25' as start_on, date '2026-12-19' as end_on,
         12000000::bigint as target
), recurring as (
  select r.direction, sum(r.amount_minor)::bigint as minor
  from recurring_rules r, horizon h
  cross join lateral generate_series(r.next_due, least(r.until, h.end_on), interval '1 month') d
  where r.is_active
  group by r.direction
), resources as (
  select a.id as account_id, a.opening_balance_minor,
         a.opening_balance_minor + 210000
           + coalesce((select minor from recurring where direction = 'credit'), 0) as available,
         coalesce((select minor from recurring where direction = 'debit'), 0)
           + (select sum(p.amount_minor) from planned_transactions p, horizon h
              where p.direction = 'debit' and p.expected_on <= h.end_on) as committed
  from accounts a where a.name = 'Demo bank'
)
insert into goals (name, account_id, target_minor, target_date, is_primary,
                   start_date, start_balance_minor, baseline_weekly_minor)
select 'Demo savings', r.account_id, h.target, h.end_on, true, h.start_on,
       r.opening_balance_minor,
       round((r.available - r.committed - h.target)::numeric * 7 / (h.end_on - h.start_on + 1))::bigint
from resources r cross join horizon h;

-- A same-day change demonstrates the audit record. Later edits create new periods.
insert into goal_changes (goal_id, old_target_minor, new_target_minor,
                          old_target_date, new_target_date,
                          old_baseline_weekly_minor, new_baseline_weekly_minor,
                          reason, effective_at, applied)
select g.id, g.target_minor + 1000000, g.target_minor, g.target_date, g.target_date,
       g.baseline_weekly_minor - round(1000000::numeric * 7 / (g.target_date - g.start_date + 1))::bigint,
       g.baseline_weekly_minor,
       'Demo: a lower target releases resources into the weekly allowance',
       timestamptz '2026-08-25 09:00:00+05:30', true
from goals g where g.is_primary;

-- A repeating scheduled item [0045]: the Mobile #3 rows above become one series, which
-- keeps writing pending rows 90 days ahead.
with s as (
  insert into planned_series (stem, account_id, category_id, amount_minor, step_days,
                              month_end, splitwise_payable, last_on)
  select 'Mobile #3', a.id, c.id, 28000, 28, false, false, date '2027-01-13'
  from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Subscriptions'
  returning id
)
update planned_transactions p set series_id = s.id
from s where planned_stem(p.name) = 'Mobile #3';

-- A payee the pay-and-log Shortcut has learned from a scanned QR [0048].
insert into merchants (name, upi_id, default_category_id)
select 'Corner Cafe', 'cornercafe@okexample', id from categories where name = 'Food';
