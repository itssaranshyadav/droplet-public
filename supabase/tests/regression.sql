-- Regression suite. Every case here is a defect that was live in the PRD's §6 DDL, or
-- one found by a later audit. Any line printing FAIL means a fix was reverted; read the
-- matching note in CLAUDE.md before changing anything to make it pass.
--
--   npx supabase db query --linked -f supabase/tests/regression.sql
--   psql -f supabase/tests/regression.sql
--
-- Results accumulate into a temp table and are emitted by a single SELECT at the end,
-- rather than one SELECT per assertion. psql prints every result set, but
-- `supabase db query` returns only the last one -- so the original shape showed a single
-- line and hid every other assertion, passing or failing, from the only tool available
-- here without a direct psql connection.
--
-- The whole file runs in one transaction and rolls back, so it is safe against live
-- data. Assertions are written as deltas where the ledger's own contents would
-- otherwise change the answer.
--
-- TIME. Two rules in this schema pull against each other, and every date here has to
-- satisfy both at once:
--
--   [FIX-6]  v_account_balance drops anything occurring after now(), so a row on a
--            fixed future date is invisible to the balance.
--   [0005]   the weekly allowance charges a future-dated row against the week it
--            falls in, so the same row IS visible to spend.
--
-- Seventeen assertions were failing on exactly this. The fixture pinned
-- opening_balance_as_of to 2026-09-18 and then wrote rows at now() - 30 minutes;
-- while the calendar sits before September those rows fall BEHIND the anchor, the
-- balance cannot be moved at all, and every assertion about it passes or fails
-- vacuously. The FIX-1 assertion that set the anchor was itself vacuous.
--
-- So: anything asserted against the BALANCE is dated relative to now(), and the
-- anchor with it. Anything asserted against SPEND or the goal horizon keeps its
-- fixed date, because those views have no now() clip and a fixed date is what makes
-- the week and month bucketing assertions mean anything.
--
-- `ist(days, clock)` builds a timestamptz from an IST wall-clock time on an IST
-- calendar day offset from today -- the only correct way to say "13:00 yesterday" in
-- a database running UTC, and the thing every date in this schema is written against.

begin;

create or replace function ist(day_offset int, clock time) returns timestamptz
language sql as $$
  select (((now() at time zone 'Asia/Kolkata')::date + day_offset) + clock)
           at time zone 'Asia/Kolkata';
$$;

create or replace function t_ins(ts text, amt bigint, share bigint, cat text,
                                 dir txn_direction default 'debit', src text default 'manual',
                                 rr uuid default null, pt uuid default null, ref uuid default null)
returns uuid language sql as $$
  insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                            account_id, category_id, recurring_rule_id,
                            planned_transaction_id, refund_of)
  select ts::timestamptz, amt, share, dir, src, a.id, c.id, rr, pt, ref
  from accounts a, categories c
  where a.name = 'SBI Expense' and c.name = cat
  returning id;
$$;

create or replace function chk(label text, got numeric, want numeric)
returns text language sql as $$
  select case when got = want then 'PASS  ' else 'FAIL  ' end
      || label || '  (got ' || got || ', want ' || want || ')';
$$;

create temp table _r (seq serial primary key, line text);

-- v_discretionary_monthly is whole-month and not goal-scoped [0008], so on a
-- ledger actually living through September when this suite runs, it already
-- holds real spend before the fixture below adds anything -- captured here,
-- before any of it runs, so the two [0008] assertions further down can be
-- deltas. Same reason [FIX-8] below asserts a delta rather than against a
-- fresh 0; this one just went uncaught longer because month='2026-09-01' had
-- never before been the CURRENT month while the suite was run.
create temp table monthly_before as
  select coalesce((select spend_minor from v_discretionary_monthly
                    where month = '2026-09-01'), 0) as spend;

-- FIX-9: a refund of a COMMITTED item must not net against drift.
select t_ins('2026-09-14T12:00+05:30', 1000000, 1000000, 'Travel', 'debit', 'autopost',
             null, (select id from planned_transactions where name = 'Flight home'));
select t_ins('2026-09-15T12:00+05:30', 1000000, 1000000, 'Travel', 'credit', 'manual',
             null, null,
             (select id from transactions where planned_transaction_id is not null
                and amount_minor = 1000000 limit 1));
-- FIX-9 counterpart: a refund of a DISCRETIONARY item must net.
select t_ins('2026-09-16T12:00+05:30', 50000, 50000, 'Shopping');
select t_ins('2026-09-17T12:00+05:30', 50000, 50000, 'Shopping', 'credit', 'manual',
             null, null,
             (select id from transactions where amount_minor = 50000 and direction = 'debit'));
-- Splitwise: paid 1000, my share 200. Then a settlement credit that must not touch drift.
select t_ins('2026-09-18T12:00+05:30', 100000, 20000, 'Food');
select t_ins('2026-09-19T12:00+05:30', 80000, 80000, 'Misc', 'credit');

insert into _r (line) select chk('week 14 Sep drift = 200.00 only',
           (select spend_minor from v_discretionary_weekly where week_start = '2026-09-14'),
           20000);

-- 0008: the same rows through the monthly view. Only the 500.00 Shopping debit, its
-- 500.00 refund and the 200.00 food share are discretionary, so this fixture adds
-- 200.00 net to September. Before 0008 the cancelled flight's refund landed here too
-- and would have added -9,800.00: [FIX-9] had been applied to the weekly view alone.
insert into _r (line) select chk('monthly excludes refund of a committed item',
           (select spend_minor from v_discretionary_monthly where month = '2026-09-01')
             - (select spend from monthly_before),
           20000);
-- The settlement credit carries no refund_of, so it is not netted anywhere. Had it
-- been, this fixture's contribution would read -600.00 instead.
insert into _r (line) select chk('settlement credit nets nowhere (monthly)',
           (select spend_minor from v_discretionary_monthly where month = '2026-09-01')
             - (select spend from monthly_before),
           20000);

-- FIX-8: spend outside the goal horizon must not enter a prorated boundary week.
--
-- Measured as a delta rather than against 0. Asserting an absolute of zero only holds on
-- a freshly seeded database -- run against a ledger that already has real spending in
-- the first week and the check fails for a reason that has nothing to do with FIX-8.
create temp table horizon_before as
  select (select spend_minor from v_discretionary_weekly where week_start = '2026-08-24') pre,
         (select spend_minor from v_discretionary_weekly where week_start = '2026-12-14') post;
select t_ins('2026-08-24T12:00+05:30', 300000, 300000, 'Shopping');   -- day before start
select t_ins('2026-12-20T12:00+05:30', 400000, 400000, 'Shopping');   -- day after target
insert into _r (line) select chk('pre-start spend excluded',
           (select spend_minor from v_discretionary_weekly where week_start = '2026-08-24')
             - (select pre from horizon_before), 0);
insert into _r (line) select chk('post-target spend excluded',
           (select spend_minor from v_discretionary_weekly where week_start = '2026-12-14')
             - (select post from horizon_before), 0);

-- 0009: the flags v_txn_feed hands the client. These are the rule the browser used to
-- re-derive from a 2,000-row window, which meant a refund whose parent had scrolled out
-- of that window silently stopped netting. Evaluated in SQL the parent is always
-- reachable, so these four cases pin the four answers.
insert into _r (line) select chk('feed: refund of a committed item does not count',
           (select count(*) from v_txn_feed
            where direction = 'credit' and amount_minor = 1000000 and counts_spend), 0);
insert into _r (line) select chk('feed: refund of a discretionary item does count',
           (select count(*) from v_txn_feed
            where direction = 'credit' and amount_minor = 50000 and counts_spend), 1);
insert into _r (line) select chk('feed: settlement credit never counts',
           (select count(*) from v_txn_feed
            where direction = 'credit' and amount_minor = 80000 and counts_spend), 0);
insert into _r (line) select chk('feed: committed rows are not discretionary',
           (select count(*) from v_txn_feed
            where planned_transaction_id is not null and is_discretionary), 0);

-- FIX-5: 02:00 IST on the 1st belongs to that month, not the previous one.
select t_ins('2026-10-01T02:00+05:30', 100000, 100000, 'Groceries');
insert into _r (line) select chk('IST month bucketing',
           (select spend_minor from v_discretionary_monthly where month = '2026-10-01'), 100000);

-- IST week bucketing: 00:30 Monday IST belongs to that Monday's week.
select t_ins('2026-11-02T00:30+05:30', 60000, 60000, 'Commute');
insert into _r (line) select chk('IST week bucketing',
           (select spend_minor from v_discretionary_weekly where week_start = '2026-11-02'), 60000);

-- FIX-10: unelapsed weeks contribute nothing to cumulative drift.
insert into _r (line) select chk('future weeks excluded from drift',
           (select count(*) from v_goal_drift where not is_elapsed and cumulative_drift_minor
              <> (select coalesce(max(cumulative_drift_minor) filter (where is_elapsed), 0)
                  from v_goal_drift)), 0);

-- FIX-2: the Shortcut cannot write a committed-only category.
do $$
begin
  perform t_ins('2026-09-20T12:00+05:30', 1600000, 1600000, 'Rent', 'debit', 'shortcut');
  insert into _r (line) values ('FAIL  shortcut guard did not fire');
exception when others then
  if sqlerrm like '%committed-only%' then
    insert into _r (line) values ('PASS  shortcut guard blocks Rent');
  else raise; end if;
end $$;

-- v_goal_projection: a commitment dated past the horizon was never inside the baseline,
-- so it must not appear in what is still to be paid before the target. Without the
-- filter the January recharges land in committed_remaining and the projection reports a
-- landing short by their total.
create temp table proj_before as select * from v_goal_projection;
insert into planned_transactions (name, account_id, category_id, amount_minor,
                                  direction, expected_on, confidence)
select 'Post-horizon probe', a.id, c.id, 500000, 'debit', date '2027-02-01', 'certain'
from accounts a, categories c where a.name = 'SBI Expense' and c.name = 'Subscriptions';
insert into _r (line) select chk('post-horizon commitment excluded from projection',
           (select committed_remaining_minor from v_goal_projection)
             - (select committed_remaining_minor from proj_before), 0);

-- 0008: one definition of discretionary spend, so the projection must reproduce the
-- weekly view exactly rather than restating the rule and drifting from it. This is the
-- assertion that catches a refund of a committed item, a settlement credit, a transfer
-- leg or a horizon slip appearing in one view and not the other.
--
-- It replaces an earlier check that asserted future-dated spend stays out of the pool.
-- That encoded the wrong intent: 0005 settled deliberately that the weekly allowance
-- charges an expense dated Friday on Wednesday, and the projection follows the
-- allowance, not the balance.
-- 0010: "per day so far" averages completed days only. Spending more today must not
-- move it -- both ends of the average exclude today, so a partial day cannot drag the
-- rate down and then let it climb back as the day fills in.
create temp table avg_before as select avg_daily_spend_minor a, completed_days c,
                                       elapsed_days e from v_goal_projection;
select t_ins(to_char((now() at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD')
               || 'T11:00+05:30', 777700, 777700, 'Shopping');
insert into _r (line) select chk('today does not move the per-day average',
           (select avg_daily_spend_minor from v_goal_projection),
           (select a from avg_before));
-- Inside the horizon exactly one day separates them: today is elapsed but not complete.
insert into _r (line) select chk('completed_days is elapsed_days minus today',
           (select e - c from avg_before), 1);

select t_ins('2026-11-05T12:00+05:30', 250000, 250000, 'Shopping');
insert into _r (line) select chk('projection spend = sum of the weekly view',
           (select discretionary_spent_minor from v_goal_projection),
           (select sum(spend_minor) from v_discretionary_weekly));
insert into _r (line) select chk('projection txn count = sum of the weekly view',
           (select discretionary_txn_count from v_goal_projection),
           (select sum(txn_count) from v_discretionary_weekly));

-- FIX-1 / FIX-6: reconciling in the evening must not re-subtract the same day's spend.
-- 0011: recurring rules stop at `until`. Run the poster far past the horizon and no
-- rule may post beyond its own cutoff. Unfixed, this posts rent and the dinner plan
-- every month forever -- 63,000.00 of charges that never happen, by 31 March alone,
-- appearing silently at 09:00 IST.
--
-- Deliberately the whole poster rather than a query over the rules: the bug would have
-- lived in post_due_commitments, so the assertion has to exercise it.
create temp table poster_before as select count(*) c from transactions;
select post_due_commitments(date '2027-06-30');
insert into _r (line) select chk('no rule posts after its until date',
  (select count(*) from transactions t
     join recurring_rules r on r.id = t.recurring_rule_id
   where t.source = 'autopost' and r.until is not null and t.posted_at > r.until), 0);
-- Rent is the one rule that outlives the goal date, and only by a day.
insert into _r (line) select chk('rent posts 4 times, last on 20 Dec',
  (select count(*) from transactions t join recurring_rules r on r.id = t.recurring_rule_id
   where r.name = 'Rent' and t.source = 'autopost' and t.posted_at <= date '2026-12-20'), 4);
insert into _r (line) select chk('dinner plan posts 3 times, no December block',
  (select count(*) from transactions t join recurring_rules r on r.id = t.recurring_rule_id
   where r.name = 'Dinner plan' and t.source = 'autopost'), 3);
-- The recurring half of PRD 6A's committed schedule, to the rupee:
--   rent 64,000 + dinner 11,250 + Claude 7,996 + Jio 2,828
--   + Netflix 796 + YouTube 356 + Spotify 276  =  87,502
-- Scoped to rule-linked rows on purpose. An earlier fixture in this file posts the
-- flight by hand with source 'autopost', so counting every autopost row would measure
-- the suite rather than the schedule.
--
-- Netflix's 796.00 (4 occurrences) is subtracted from the PRD total: it was
-- genuinely cancelled in production [0022 / income-link-fix session], `until`
-- set before its own next_due, so it will never post again. This assertion
-- reads live data, not a fixture the suite controls, so a real cancellation
-- has to be reflected here rather than making the schedule look broken.
insert into _r (line) select chk('recurring schedule totals 86,706.00 (Netflix cancelled)',
  (select coalesce(sum(t.amount_minor), 0) from transactions t
   where t.source = 'autopost' and t.recurring_rule_id is not null), 8670600);

-- FIX-1: opening_balance_as_of is timestamptz, not date. A date anchor truncates to
-- 00:00 UTC, which is 05:30 IST, so reconciling at 20:00 IST would leave everything
-- logged between 05:30 and 20:00 that day still counted against the figure you had
-- just measured -- the same money subtracted twice.
--
-- The anchor is 20:00 IST YESTERDAY. Yesterday rather than today so that now() is
-- always past it whatever hour the suite runs at, and 20:00 rather than an offset
-- from now() because the truncation this catches is a wall-clock one: under a date
-- column the anchor would collapse to 05:30 IST and the 13:00 row below would be
-- wrongly counted.
--
-- Both assertions are deltas. An absolute would be hostage to whatever the real
-- ledger holds from the last day and a half.
update accounts set opening_balance_minor = 2000000,
                    opening_balance_as_of = ist(-1, time '20:00');

create temp table bal_before as select (select balance_minor from v_account_balance) b;

-- Earlier on the anchor's own IST day, before its time: already inside the figure
-- that was confirmed, so it must not be subtracted again.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select ist(-1, time '13:00'), 80000, 80000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';
insert into _r (line) select chk('[FIX-1] spend before the anchor is not re-subtracted',
           (select balance_minor from v_account_balance) - (select b from bal_before), 0);

-- After the anchor on that same IST day: this one really has left the account since
-- the reading, so the balance must follow it. Without this the assertion above would
-- pass on an anchor that swallowed everything.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select ist(-1, time '22:00'), 80000, 80000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';
insert into _r (line) select chk('[FIX-1] spend after the anchor does move the balance',
           (select balance_minor from v_account_balance) - (select b from bal_before), -80000);

-- ── [0012] spend that never touched the bank ────────────────────────────────
--
-- Three shapes the schema could not previously tell apart, asserted against both
-- sides at once: what the allowance charges, and what the balance does. Getting one
-- right while the other is wrong is the whole failure mode here.

-- Baselines, so each assertion measures its own row rather than the whole fixture.
create temp table _b as
  select (select balance_minor from v_account_balance) as bank,
         (select coalesce(sum(signed_minor), 0) from v_discretionary_txn) as spend;

-- Dated relative to now(), not to a fixed September day: these two assert what the
-- BALANCE does, and [FIX-6] drops anything after now() from it. Ninety minutes back
-- is comfortably after the anchor set above (20:00 IST yesterday) at any hour.
--
-- Someone else paid. amount IS your share; nothing left the account.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, affects_balance)
select now() - interval '90 minutes', 62000, 62000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app', false;

insert into _r (line) select chk('[0012] someone else paid charges the allowance',
  (select coalesce(sum(signed_minor), 0) from v_discretionary_txn),
  (select spend from _b) + 62000);
insert into _r (line) select chk('[0012] someone else paid leaves the balance alone',
  (select balance_minor from v_account_balance), (select bank from _b));

-- Settling that up. The mirror image: the bank moves, the allowance must not, because
-- the meal was charged on the day it was eaten. Charging it again is the double-count
-- the position-tracking design exists to avoid.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, affects_balance)
select now() - interval '80 minutes', 62000, 0, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Misc'), 'app', true;

insert into _r (line) select chk('[0012] settling up moves the balance',
  (select balance_minor from v_account_balance), (select bank from _b) - 62000);
insert into _r (line) select chk('[0012] settling up does not charge the allowance',
  (select coalesce(sum(signed_minor), 0) from v_discretionary_txn),
  (select spend from _b) + 62000);

-- 0012 refused a credit that does not land, on the grounds that "a credit that never
-- arrived is not a thing". 0014 dropped that constraint, because it is a thing: a
-- friend hands you cash, and it arrives just not into SBI Expense. The assertion is
-- kept and inverted rather than deleted -- the constraint's absence is now load-bearing
-- for the [0014] block below, and a line saying so is what stops it being reinstated
-- by someone reading 0012 alone.
do $$
declare fired boolean := false;
begin
  begin
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                              account_id, category_id, source, affects_balance)
    select now(), 10000, 0, 'credit', (select id from accounts limit 1),
           (select id from categories where name = 'Misc'), 'app', false;
  exception when check_violation then fired := true;
  end;
  insert into _r (line) select chk('[0014] a credit that lands as cash is allowed',
    fired::int, 0);
end $$;

-- The app is a write path now, so the guard that keeps the Shortcut honest has to
-- cover it too. Without this an app row could name a committed-only category and
-- land in drift as if it were yours to control.
do $$
declare fired boolean := false;
begin
  begin
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                              account_id, category_id, source)
    select now(), 10000, 10000, 'debit', (select id from accounts limit 1),
           (select id from categories where name = 'Rent'), 'app';
  exception when others then fired := true;
  end;
  insert into _r (line) select chk('[0012] app cannot log a committed category',
    fired::int, 1);
end $$;

-- ── [0013] the derived Splitwise position ───────────────────────────────────
--
-- A confirmed reading plus the movement every shared row since implies. Asserted
-- against a fresh anchor so the figures are the deltas themselves rather than
-- whatever the fixture above happens to leave behind.
--
-- Validated against real measured data before it shipped: with the anchor at the
-- 27 Aug reading, the view predicted the 28 Aug position to the rupee (3,791.33
-- against a measured 3,791.33), and flagged 419.24 of movement on 29 Aug that no
-- transaction accounted for. That second number is what the view is for.

-- `on conflict do nothing` with no target would silently insert a duplicate if
-- assets.name is not unique, and the snapshot insert below would then write one row
-- per duplicate and double the position. An explicit not-exists says what is meant.
insert into assets (name, is_liability)
  select 'Splitwise', false
  where not exists (select 1 from assets where name = 'Splitwise');
-- taken_at pinned to the end of the anchor's IST day, which is what this block's fixed
-- dates were written against [0019]. Left to default now() the anchor would be 30 Aug
-- while the rows below sit in September, and every one of them -- including the
-- deliberately backdated one -- would count.
insert into asset_snapshots (asset_id, as_of, value_minor, taken_at)
  select id, date '2026-09-15', 100000,
         (date '2026-09-16')::timestamp at time zone 'Asia/Kolkata'
  from assets where name = 'Splitwise'
  on conflict (asset_id, as_of) do update
    set value_minor = excluded.value_minor, taken_at = excluded.taken_at;
delete from asset_snapshots s using assets a
  where a.id = s.asset_id and a.name = 'Splitwise' and s.as_of <> date '2026-09-15';

-- Every figure below is a delta from here. The anchor is 15 September, and the
-- fixture above has already written shared rows dated after it -- a 1,000/200 split,
-- a friend's card, a settlement -- so "nothing has moved yet" is only ever true
-- relative to what this file has itself put there. The block claimed a fresh anchor
-- gave it clean absolutes; it never did, and asserting 0 was measuring the fixture.
create temp table _pos as
  select (select since_minor from v_splitwise_position) as since,
         (select moves_since from v_splitwise_position) as moves;

insert into _r (line) select chk('[0013] anchor is the newest reading',
  (select confirmed_minor from v_splitwise_position), 100000);
insert into _r (line) select chk('[0013] an ordinary expense moves nothing',
  (select since_minor from v_splitwise_position), (select since from _pos));

-- You paid 900, ate 300. The other 600 is owed to you.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select timestamptz '2026-09-16 13:00:00+05:30', 90000, 30000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';
insert into _r (line) select chk('[0013] you covered others: +600',
  (select since_minor from v_splitwise_position), (select since from _pos) + 60000);

-- Their card, your share 500. You owe it.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, affects_balance)
select timestamptz '2026-09-17 13:00:00+05:30', 50000, 50000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app', false;
insert into _r (line) select chk('[0013] their card: -500',
  (select since_minor from v_splitwise_position), (select since from _pos) + 60000 - 50000);

-- Settling up. You paid 600, ate none of it, so you are owed 600 less.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select timestamptz '2026-09-18 11:00:00+05:30', 60000, 0, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Misc'), 'app';
insert into _r (line) select chk('[0013] you settled up: +600',
  (select since_minor from v_splitwise_position),
  (select since from _pos) + 60000 - 50000 + 60000);

insert into _r (line) select chk('[0013] expected is anchor plus movement',
  (select expected_minor from v_splitwise_position),
  100000 + (select since from _pos) + 70000);
insert into _r (line) select chk('[0013] three rows moved it',
  (select moves_since from v_splitwise_position), (select moves from _pos) + 3);

-- Rent is not split with anyone. Committed rows are excluded by the link columns,
-- the same rule that keeps them out of the allowance [invariant 2].
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, recurring_rule_id)
select timestamptz '2026-09-20 00:05:00+05:30', 1600000, 1600000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Rent'), 'autopost',
       (select id from recurring_rules where name = 'Rent');
insert into _r (line) select chk('[0013] committed rows never move the position',
  (select since_minor from v_splitwise_position), (select since from _pos) + 70000);

-- A row dated on or before the anchor is already inside the figure you confirmed.
-- Counting it again is exactly the double-count that writing a snapshot per log
-- would have caused, and is why this is derived rather than stored.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select timestamptz '2026-09-14 13:00:00+05:30', 80000, 20000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';
insert into _r (line) select chk('[0013] backdated before the anchor is not recounted',
  (select since_minor from v_splitwise_position), (select since from _pos) + 70000);

-- Net worth deliberately does NOT follow the derived figure: it stays on the
-- reading someone actually measured.
insert into _r (line) select chk('[0013] net worth still uses the confirmed reading',
  (select assets_minor from v_net_worth), 100000);

-- ── [0014] being paid back, into the bank or in cash ────────────────────────
--
-- You cover a 1,000 group bill, 300 is yours, and a friend hands it back within
-- minutes. Two shapes, and the difference is only whether the money reached the
-- account this schema tracks. Neither may touch the allowance: you ate your 300 and
-- were charged for it, and what came back was never yours to spend.
--
-- Dates are relative to now() rather than fixed, because these assertions sit at the
-- junction of two time rules that pull opposite ways. [FIX-6] drops anything occurring
-- after now() from the balance, so a fixed future date makes the balance assertions
-- pass vacuously; and v_splitwise_position only counts rows dated after its anchor, so
-- a date in the past is invisible to the position. Both were hit while writing this.
--
-- The anchor is two IST days back, not one. At one it broke when the suite was run
-- near midnight IST: now() - 30 minutes fell on the previous IST day, which is not
-- strictly after an anchor set to that same day, so the row vanished from the position
-- while the row ten minutes later still counted. Exactly the 00:00-05:30 boundary
-- every date in this schema is written against.

delete from asset_snapshots s using assets a
  where a.id = s.asset_id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, taken_at)
  select id, (now() at time zone 'Asia/Kolkata')::date - 2, 100000, now() - interval '2 days'
  from assets where name = 'Splitwise';

create temp table _c as
  select (select balance_minor from v_account_balance) as bank,
         (select coalesce(sum(signed_minor), 0) from v_discretionary_txn) as spend,
         (select expected_minor from v_splitwise_position) as pos;

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select now() - interval '30 minutes', 100000, 30000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';

insert into _r (line) select chk('[0014] the bill charges only your share',
  (select coalesce(sum(signed_minor), 0) from v_discretionary_txn),
  (select spend from _c) + 30000);
insert into _r (line) select chk('[0014] the bill leaves 700 owed to you',
  (select expected_minor from v_splitwise_position), (select pos from _c) + 70000);
insert into _r (line) select chk('[0014] the bill leaves the account',
  (select balance_minor from v_account_balance), (select bank from _c) - 100000);

-- Half back, by transfer. settles_split, because 0015 made it load-bearing after this
-- block was written: v_splitwise_position took EVERY credit as money coming back until
-- then, so the flag was implicit and the row did not need it. Without it now the
-- position does not fall and this assertion, plus the cash one below that follows from
-- it, both read 350.00 high. This is the row settle.ts writes.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, affects_balance, settles_split)
select now() - interval '20 minutes', 35000, 0, 'credit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app', true, true;

insert into _r (line) select chk('[0014] repaid to the bank: balance rises',
  (select balance_minor from v_account_balance), (select bank from _c) - 100000 + 35000);
insert into _r (line) select chk('[0014] repaid to the bank: allowance untouched',
  (select coalesce(sum(signed_minor), 0) from v_discretionary_txn),
  (select spend from _c) + 30000);
insert into _r (line) select chk('[0014] repaid to the bank: owed falls to 350',
  (select expected_minor from v_splitwise_position), (select pos from _c) + 35000);

-- The rest in cash. This is the row 0012's constraint rejected: money that arrived,
-- but not into any account this schema tracks.
-- settles_split here is truthful rather than load-bearing: the `not affects_balance`
-- branch decides this row before the credit branch is reached. It is set because it is
-- what the app writes, and a fixture that disagrees with the app is the thing this
-- file exists to catch.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, affects_balance, settles_split)
select now() - interval '10 minutes', 35000, 0, 'credit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app', false, true;

insert into _r (line) select chk('[0014] repaid in cash: balance does NOT move',
  (select balance_minor from v_account_balance), (select bank from _c) - 100000 + 35000);
insert into _r (line) select chk('[0014] repaid in cash: allowance untouched',
  (select coalesce(sum(signed_minor), 0) from v_discretionary_txn),
  (select spend from _c) + 30000);
insert into _r (line) select chk('[0014] repaid in cash: nothing left owed',
  (select expected_minor from v_splitwise_position), (select pos from _c));

-- ── [0015] not every credit is a settlement ─────────────────────────────────
--
-- v_splitwise_position took EVERY credit as money coming back from someone. That held
-- while settlements were the only credits the app could write, and stopped holding the
-- moment income arrived by hand: a stipend would have knocked its own value off what
-- you are owed and left the check reporting a gap no transaction explained -- the view
-- manufacturing exactly the phantom it exists to catch.
--
-- Anchor and relative dates for the same two reasons as [0014] above.

delete from asset_snapshots s using assets a
  where a.id = s.asset_id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, taken_at)
  select id, (now() at time zone 'Asia/Kolkata')::date - 2, 100000, now() - interval '2 days'
  from assets where name = 'Splitwise';

create temp table _s as
  select (select balance_minor from v_account_balance) as bank,
         (select expected_minor from v_splitwise_position) as pos;

-- A stipend paid by hand. Nobody owed it to you.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, settles_split)
select now() - interval '30 minutes', 74250, 0, 'credit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Misc'), 'app', false;

insert into _r (line) select chk('[0015] money in raises the bank',
  (select balance_minor from v_account_balance), (select bank from _s) + 74250);
insert into _r (line) select chk('[0015] money in leaves the position alone',
  (select expected_minor from v_splitwise_position), (select pos from _s));

-- Someone squaring up. Same direction, same share, opposite meaning.
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, settles_split)
select now() - interval '20 minutes', 50000, 0, 'credit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Misc'), 'app', true;

insert into _r (line) select chk('[0015] a settlement raises the bank too',
  (select balance_minor from v_account_balance), (select bank from _s) + 74250 + 50000);
insert into _r (line) select chk('[0015] a settlement lowers what you are owed',
  (select expected_minor from v_splitwise_position), (select pos from _s) - 50000);

-- What a payment does to the position is decided by its share, so the flag is
-- meaningless on a debit and the table refuses it rather than quietly ignoring it.
do $$
declare fired boolean := false;
begin
  begin
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                              account_id, category_id, source, settles_split)
    select now(), 1000, 1000, 'debit', (select id from accounts limit 1),
           (select id from categories where name = 'Misc'), 'app', true;
  exception when check_violation then fired := true;
  end;
  insert into _r (line) select chk('[0015] a debit cannot claim to settle', fired::int, 1);
end $$;

-- ── [0017] correcting an entry, and removing one ────────────────────────────
--
-- These replace refunds. refund_of exists and [FIX-9] knows how to net one, but
-- nothing could ever write the column, so a returned purchase had no expression at
-- all. Correcting the row in place also puts the money back in the week it was
-- committed rather than the week the shop got round to processing it.
--
-- `check (amount_minor > 0)` was the only obstacle and it was a real guard. It is kept
-- where it still earns its place -- /ingest refuses to CREATE a zero amount, because a
-- freshly logged nothing is always a typo -- while an edit may reach zero, where it is
-- deliberate and visible on the screen making it.

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select now() - interval '10 minutes', 149140, 149140, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Shopping'), 'app';

create temp table _t as
  select id, (select coalesce(sum(signed_minor), 0) from v_discretionary_txn) as spend
  from transactions where amount_minor = 149140;

update transactions set amount_minor = 0, my_share_minor = 0 where id = (select id from _t);

insert into _r (line) select chk('[0017] amount can be corrected to zero',
  (select amount_minor from transactions where id = (select id from _t)), 0);
insert into _r (line) select chk('[0017] zeroing gives the allowance back',
  (select coalesce(sum(signed_minor), 0) from v_discretionary_txn),
  (select spend from _t) - 149140);

-- Direction carries the sign, so a negative amount has no meaning anywhere here.
do $$
declare fired boolean := false;
begin
  begin
    update transactions set amount_minor = -100 where id = (select id from _t);
  exception when check_violation then fired := true;
  end;
  insert into _r (line) select chk('[0017] a negative amount is still refused', fired::int, 1);
end $$;

-- Still enforced, and this is what forces the client to lower the share in the same
-- statement when an amount is edited downward past it.
do $$
declare fired boolean := false;
begin
  begin
    update transactions set my_share_minor = 5000 where id = (select id from _t);
  exception when check_violation then fired := true;
  end;
  insert into _r (line) select chk('[0017] share above amount still refused', fired::int, 1);
end $$;

delete from transactions where id = (select id from _t);
insert into _r (line) select chk('[0017] the row can be deleted outright',
  (select count(*) from transactions where id = (select id from _t)), 0);

-- ── [0018] the bank balance is checked, not trusted ─────────────────────────
--
-- v_account_balance is an inference: opening balance plus everything Droplet was told
-- about. balance_reconciliations is the only thing that can catch what it never heard
-- -- an expense simply not logged, a fee, an interest credit -- and it had no reader
-- and no writer until 0018.
--
-- The assertion that matters most is that recording a reconciliation must NOT move the
-- balance. delta_minor is the size of the leak, and a leak that patches itself cannot
-- be measured.
--
-- Every figure is a delta from a baseline captured here. Earlier blocks write rows at
-- now() minus minutes, which are after any anchor recent enough to be useful, so
-- "nothing has moved yet" is only true relative to what this file has already put
-- there. The account anchor is the one set by the [FIX-1] block above -- 20:00 IST
-- yesterday -- which every row below is comfortably after.

delete from balance_reconciliations;

create temp table _bank as
  select account_id, derived_minor from v_reconciliation;

insert into _r (line) select chk('[0018] with nothing confirmed there is no reading',
  (select count(*) from v_reconciliation where checked_at is not null), 0);
insert into _r (line) select chk('[0018] derived side is the account balance',
  (select derived_minor from v_reconciliation),
  (select sum(balance_minor) from v_account_balance));

insert into balance_reconciliations (account_id, as_of, actual_minor, derived_minor)
select account_id, now() - interval '1 hour', derived_minor + 500000, derived_minor
from _bank;

-- The movement already behind us, so each assertion below measures its own row.
create temp table _moved as select moved_since_minor as m from v_reconciliation;

insert into _r (line) select chk('[0018] the delta is actual less derived',
  (select checked_delta_minor from v_reconciliation), 500000);
insert into _r (line) select chk('[0018] confirming did not move the balance',
  (select derived_minor from v_reconciliation), (select derived_minor from _bank));

-- A debit after the anchor moves both: the balance falls, and moved_since says by how
-- much, which is what decides whether a stale reading still means anything.
select t_ins((now() - interval '30 minutes')::text, 120000, 120000, 'Food');

insert into _r (line) select chk('[0018] a debit since the reading is counted',
  (select moved_since_minor from v_reconciliation), (select m from _moved) - 120000);
insert into _r (line) select chk('[0018] and the derived balance falls with it',
  (select derived_minor from v_reconciliation), (select derived_minor from _bank) - 120000);
insert into _r (line) select chk('[0018] the reading itself does not move',
  (select checked_actual_minor from v_reconciliation),
  (select derived_minor from _bank) + 500000);

-- [0012] someone else's card never touched this account, so it cannot appear in a
-- movement measured against the account.
-- Named tid, not id: plpgsql refuses a bare `id` that could mean either the variable
-- or the column, and the error is at runtime rather than at create time.
do $$
declare tid uuid;
begin
  tid := t_ins((now() - interval '20 minutes')::text, 50000, 50000, 'Food');
  update transactions set affects_balance = false where transactions.id = tid;
end $$;

insert into _r (line) select chk('[0018] a friend-paid row moves nothing here',
  (select moved_since_minor from v_reconciliation), (select m from _moved) - 120000);

-- [FIX-6] a future-dated row has not left the account yet, so it belongs to neither
-- figure. The same clip v_account_balance applies.
select t_ins((now() + interval '2 days')::text, 90000, 90000, 'Food');

insert into _r (line) select chk('[0018] a future-dated row is not movement yet',
  (select moved_since_minor from v_reconciliation), (select m from _moved) - 120000);
insert into _r (line) select chk('[0018] nor is it in the balance yet',
  (select derived_minor from v_reconciliation), (select derived_minor from _bank) - 120000);

-- A row dated BEHIND the anchor is inside the balance and outside the movement. Not a
-- defect -- moved_since answers "what has been dated since the reading", and the
-- derivation on the far side of the anchor can still change, by a backdated entry or
-- by an amount corrected in place [0017]. It is asserted because the sheet stacks the
-- two figures and a reader will try to subtract one from the other; measured on the
-- live ledger the day 0018 shipped, 5.00 of a 19,894.76 reading sat in this gap.
select t_ins((now() - interval '3 hours')::text, 30000, 30000, 'Food');

insert into _r (line) select chk('[0018] a backdated row still moves the balance',
  (select derived_minor from v_reconciliation),
  (select derived_minor from _bank) - 120000 - 30000);
insert into _r (line) select chk('[0018] but is not movement since the reading',
  (select moved_since_minor from v_reconciliation), (select m from _moved) - 120000);

-- Two readings in one day are two measurements, not a correction of the first: the
-- view takes the most recent, and the earlier one stays in the table as the series
-- that turns one delta into a trend.
insert into balance_reconciliations (account_id, as_of, actual_minor, derived_minor)
select account_id, now(), derived_minor, derived_minor from _bank;

insert into _r (line) select chk('[0018] the newest reading wins',
  (select checked_delta_minor from v_reconciliation), 0);
insert into _r (line) select chk('[0018] and the earlier one is kept',
  (select count(*) from balance_reconciliations), 2);

-- ── [0019] the anchor is an instant, not a day ──────────────────────────────
--
-- asset_snapshots.as_of is a date, and the view used to count rows whose IST date was
-- strictly after it. So confirming a reading blinded the check for the rest of that day:
-- a row logged afterwards was neither inside the confirmed figure, which was measured
-- before it existed, nor after the anchor. It reappeared at midnight.
--
-- Observed on the live ledger. A 1,048.00 bill with a 264.00 share moved the position
-- and the screen flagged the gap; the reading was confirmed, which re-anchored to that
-- same day; a 466.00 row logged afterwards moved nothing at all.
--
-- This is [FIX-1] in the one table that never got it, and the fix is the same: compare
-- timestamps, with no IST cast on either side.

delete from asset_snapshots s using assets a
  where a.id = s.asset_id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, taken_at)
  select id, (now() at time zone 'Asia/Kolkata')::date, 100000, now() - interval '1 hour'
  from assets where name = 'Splitwise';

-- Deltas, because every block above has already written rows inside the last hour and
-- they are all after this anchor. Absolutes here would be measuring the fixture.
create temp table _tk as select since_minor s from v_splitwise_position;

-- Logged after the reading, the same IST day. This is the row that used to vanish.
select t_ins((now() - interval '30 minutes')::text, 46600, 0, 'Misc');

insert into _r (line) select chk('[0019] a row logged after the reading counts',
  (select since_minor from v_splitwise_position), (select s from _tk) + 46600);
insert into _r (line) select chk('[0019] and it reaches the expected figure',
  (select expected_minor from v_splitwise_position), 100000 + (select s from _tk) + 46600);

-- Logged before the reading, the same IST day. Already inside the figure that was
-- confirmed, so counting it would be the double-count the derived design avoids.
select t_ins((now() - interval '3 hours')::text, 20000, 0, 'Misc');

insert into _r (line) select chk('[0019] a row logged before it does not',
  (select since_minor from v_splitwise_position), (select s from _tk) + 46600);

-- ── [0021] correcting an already-anchored row moves the position by the CHANGE ──
--
-- A row dated well before the anchor -- so [0019]'s own rule says it should never
-- count on its own -- but then edited after it. The edit is what should move the
-- position, and by the CHANGE the edit makes, not by the row's whole new value:
-- the old value is already sitting inside confirmed_minor. [0020] got this wrong --
-- it added the new value on top of the old instead of replacing it.

create temp table _tk2 as
  select t_ins((now() - interval '10 days')::text, 52000, 26000, 'Food') as id;

create temp table _tk3 as select since_minor s from v_splitwise_position;

insert into _r (line) select chk('[0021] a backdated row is not counted yet',
  (select since_minor from v_splitwise_position), (select s from _tk3));

-- 520.00/260.00 corrected to 502.00/251.00: delta falls from 260.00 to 251.00, a
-- change of -9.00, exactly the case that shipped wrong the first time.
update transactions set amount_minor = 50200, my_share_minor = 25100
  where id = (select id from _tk2);

insert into _r (line) select chk('[0021] correcting it moves the position by the change, not the new value',
  (select since_minor from v_splitwise_position), (select s from _tk3) - 900);

-- A second edit on the same row telescopes: the position should reflect the total
-- change from the ORIGINAL 260.00, not stack on top of the first correction's -9.00.
update transactions set amount_minor = 60000, my_share_minor = 30000
  where id = (select id from _tk2);

insert into _r (line) select chk('[0021] a second edit telescopes to the original value',
  (select since_minor from v_splitwise_position), (select s from _tk3) + 4000);

-- A row dated AFTER the anchor was never folded into the confirmed figure, so an
-- edit to it must still just swap which value is current -- not layer an adjustment
-- on top the way a pre-anchor row does.
create temp table _tk5 as
  select t_ins((now() - interval '30 minutes')::text, 30000, 10000, 'Food') as id;
create temp table _tk6 as select since_minor s from v_splitwise_position;
update transactions set amount_minor = 30000, my_share_minor = 20000
  where id = (select id from _tk5);
insert into _r (line) select chk('[0021] a post-anchor row uses only its current value after an edit',
  (select since_minor from v_splitwise_position), (select s from _tk6) - 10000);

-- ── [0022] the app may carry a commitment link; the Shortcut still cannot ───
--
-- [0012] blocked ANY app-or-shortcut row from carrying a commitment link, on
-- the assumption neither could legitimately post one. The Commitments feature
-- is the first thing that does -- posting a committed expense now, or linking
-- received income to its recurring rule -- and both got rejected the first
-- time they ran for real. Shortcut's restriction is unchanged; only the app's
-- narrows to skip the committed-only-category check when a link is present.

do $$
declare fired boolean := false;
begin
  begin
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                              account_id, category_id, recurring_rule_id)
    select now(), 1000, 1000, 'debit', 'shortcut', (select id from accounts limit 1),
           (select id from categories where name = 'Rent'),
           (select id from recurring_rules where name = 'Rent');
  exception when others then fired := true;
  end;
  insert into _r (line) select chk('[0022] shortcut still cannot carry a commitment link',
    fired::int, 1);
end $$;

do $$
declare fired boolean := false;
begin
  begin
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                              account_id, category_id)
    select now(), 10000, 10000, 'debit', 'app', (select id from accounts limit 1),
           (select id from categories where name = 'Rent');
  exception when others then fired := true;
  end;
  insert into _r (line) select chk('[0022] app still cannot log an UNLINKED committed category',
    fired::int, 1);
end $$;

do $$
declare fired boolean := false;
begin
  begin
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                              account_id, category_id, recurring_rule_id)
    select now(), 10000, 10000, 'debit', 'app', (select id from accounts limit 1),
           (select id from categories where name = 'Rent'),
           (select id from recurring_rules where name = 'Rent');
  exception when others then fired := true;
  end;
  insert into _r (line) select chk('[0022] app CAN post a debit that carries a real commitment link',
    fired::int, 0);
end $$;

do $$
declare fired boolean := false;
begin
  begin
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                              account_id, category_id, recurring_rule_id)
    select now(), 7425000, 7425000, 'credit', 'app', (select id from accounts limit 1),
           (select id from categories where name = 'Misc'),
           (select id from recurring_rules where name = 'Stipend');
  exception when others then fired := true;
  end;
  insert into _r (line) select chk('[income-link-fix] app CAN link a received credit to its income rule',
    fired::int, 0);
end $$;

-- ── [income-link-fix] received income is matched by link, not category ─────
--
-- Money in always logs under Misc, never under the rule's own category, so
-- v_goal_projection's exclusion could never fire against a real logged
-- stipend. A dedicated rule keeps this isolated from the real Stipend row's
-- own history.

insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, next_due, is_active)
select 'TEST Income', a.id, c.id, 50000, 'credit', 'monthly', '2026-09-15', true
from accounts a, categories c where a.name = 'SBI Expense' and c.name = 'Misc';

create temp table _inc as select income_remaining_count as n from v_goal_projection;

-- A credit under Misc with NO link does not exclude the occurrence -- it
-- shows up as a plain credit and income_remaining is unaffected either way.
select t_ins((now())::text, 50000, 50000, 'Misc', 'credit');
insert into _r (line) select chk('[income-link-fix] an unlinked Misc credit leaves income_remaining alone',
  (select income_remaining_count from v_goal_projection), (select n from _inc));

-- Linking a credit to the rule's own occurrence excludes exactly that one,
-- dropping the count by 1 from wherever it stood (TEST Income added one
-- fresh occurrence when it was created above, then this removes it).
insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                          account_id, category_id, recurring_rule_id)
select timestamptz '2026-09-15 12:00:00+05:30', 50000, 50000, 'credit', 'app',
       (select id from accounts limit 1), (select id from categories where name = 'Misc'),
       (select id from recurring_rules where name = 'TEST Income');
insert into _r (line) select chk('[income-link-fix] a linked credit excludes its own occurrence',
  (select income_remaining_count from v_goal_projection), (select n from _inc) - 1);

-- ── [0024] rec_out/rec_in step by the rule's own cadence, not a flat month ──
--
-- generate_series always advanced by interval '1 month' regardless of
-- recurring_rules.cadence. No live rule is anything but monthly, so this was
-- invisible until a weekly or yearly commitment actually exists. A
-- TEST-prefixed weekly rule pins the fix without touching a real commitment;
-- the delta isolates its contribution from whatever the real monthly rules
-- already added.

create temp table _rec_before as
  select committed_remaining_minor, committed_remaining_count from v_goal_projection;

insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, next_due, is_active)
select 'TEST Weekly Commitment', a.id, c.id, 10000, 'debit', 'weekly', '2026-09-07', true
from accounts a, categories c where a.name = 'SBI Expense' and c.name = 'Misc';

-- The same stepping the fixed view now uses, so this pins behaviour rather
-- than re-deriving an independent expected count by hand.
create temp table _rec_expect as
  select count(*)::int as n
  from generate_series('2026-09-07'::date, '2026-12-19'::date, interval '7 days');

insert into _r (line) select chk(
  '[0024] a weekly commitment steps by 7 days, not by a flat month',
  (select committed_remaining_count from v_goal_projection)
    - (select committed_remaining_count from _rec_before),
  (select n from _rec_expect));
insert into _r (line) select chk(
  '[0024] a weekly commitment''s remaining total matches its own occurrence count',
  (select committed_remaining_minor from v_goal_projection)
    - (select committed_remaining_minor from _rec_before),
  (select n from _rec_expect) * 10000);

-- ── [0024] a goal_changes baseline move must not retroact into closed weeks ─
--
-- v_goal_drift and v_goal_projection.pool_total_minor both read the live
-- goals.baseline_weekly_minor for every day in the horizon, elapsed or not.
-- Cancelling a commitment raises the baseline through the normal path
-- (applyCommittedChange in api.ts, and scripts/change-committed.sql by
-- hand) -- and every week that had already closed was silently recomputed
-- against a baseline that did not exist when that week happened. Observed
-- live: "ahead of plan" moved from 353.xx to 403.xx with zero new
-- transactions. This block runs last, after every other block has written
-- to the ledger, for the same reason [0018]'s does: it mutates the goal
-- itself and nothing after it may depend on baseline.

create temp table _drift_before as
  select week_start, prorated_baseline_minor, cumulative_drift_minor
  from v_goal_drift where is_elapsed;

create temp table _pool_before as select pool_total_minor from v_goal_projection;

create temp table _gb as select id, baseline_weekly_minor as old_b from goals where is_primary;

update goals set baseline_weekly_minor = baseline_weekly_minor + 5000 where is_primary;

insert into goal_changes (goal_id, old_target_minor, new_target_minor,
                          old_target_date, new_target_date,
                          old_baseline_weekly_minor, new_baseline_weekly_minor,
                          reason, effective_at, applied)
select g.id, g.target_minor, g.target_minor, g.target_date, g.target_date,
       gb.old_b, gb.old_b + 5000,
       'TEST regression: simulated commitment cancellation', now(), true
from goals g, _gb gb where g.id = gb.id;

-- Every week that had already closed before this change must read exactly
-- as it did before it -- neither its prorated baseline nor its contribution
-- to cumulative drift may move.
insert into _r (line) select chk(
  '[0024] a closed week''s prorated baseline is unaffected by a later goal_changes row',
  (select count(*) from v_goal_drift d join _drift_before b using (week_start)
    where d.prorated_baseline_minor <> b.prorated_baseline_minor), 0);
insert into _r (line) select chk(
  '[0024] a closed week''s cumulative drift is unaffected by a later goal_changes row',
  (select count(*) from v_goal_drift d join _drift_before b using (week_start)
    where d.cumulative_drift_minor <> b.cumulative_drift_minor), 0);

-- A week that has not started yet sits entirely after the change, so its
-- whole span is priced at the new baseline -- proving the fix replays
-- forward correctly rather than just freezing everything.
create temp table _future_week as
  select week_start, days_in_week from v_goal_drift
  where week_start > (select today from v_goal_state)
  order by week_start limit 1;

insert into _r (line) select chk(
  '[0024] a week starting after the change reflects the new baseline in full',
  (select prorated_baseline_minor from v_goal_drift
    where week_start = (select week_start from _future_week)),
  (select round((gb.old_b + 5000) * fw.days_in_week / 7.0)
     from _gb gb, _future_week fw));

-- pool_total_minor must move by exactly the new baseline's share of the
-- days from today (inclusive) through target_date -- not by the new
-- baseline's share of the WHOLE horizon, which is what the flat multiply
-- used to do.
insert into _r (line) select chk(
  '[0024] pool_total moves only by the new baseline''s share of days from today onward',
  (select pool_total_minor from v_goal_projection) - (select pool_total_minor from _pool_before),
  (select round(5000::numeric
                * (g.target_date - greatest(g.start_date, s.today) + 1) / 7.0)::bigint
     from goals g, v_goal_state s where g.is_primary));

-- One result set, so every assertion is visible whichever client runs this.
select line from _r order by seq;

rollback;
