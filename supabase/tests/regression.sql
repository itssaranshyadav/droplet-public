-- Public regression suite using invented fixtures and the public demonstration seed.
-- Run after migrations and seed in a disposable local database:
--   psql -f supabase/tests/regression.sql
-- The transaction rolls back every fixture. Results report PASS or FAIL in one set.
-- Balance probes use relative timestamps; calendar buckets retain fixed IST dates.
-- Amount expectations are fixture arithmetic, never measurements from a private ledger.

begin;

-- These calendar-bucket fixtures deliberately share the seeded goal's fixed horizon.
do $$
declare
  today_ist date := (now() at time zone 'Asia/Kolkata')::date;
  starts_on date;
  ends_on date;
begin
  select start_date, target_date into starts_on, ends_on from goals where is_primary;
  if not found then
    raise exception 'The public regression suite requires the demonstration seed and its primary goal';
  end if;
  if today_ist < starts_on or today_ist > ends_on then
    raise exception 'Fixed-horizon regression fixtures require IST today (%) within the seeded goal (% through %). Update the demonstration seed and calendar-bucket fixtures together before running outside that horizon.',
      today_ist, starts_on, ends_on;
  end if;
end $$;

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
  where a.name = 'Demo bank' and c.name = cat
  returning id;
$$;

create or replace function chk(label text, got numeric, want numeric)
returns text language sql as $$
  select case when got = want then 'PASS  ' else 'FAIL  ' end
      || label || '  (got ' || coalesce(got::text, 'NULL')
      || ', want ' || coalesce(want::text, 'NULL') || ')';
$$;

create temp table _r (seq serial primary key, line text);

create temp table monthly_before as
  select coalesce((select spend_minor from v_discretionary_monthly
                    where month = '2026-09-01'), 0) as spend;

create temp table weekly_before as
  select coalesce((select spend_minor from v_discretionary_weekly
                    where week_start = '2026-09-14'), 0) as spend;

create temp table monthly_before_oct as
  select coalesce((select spend_minor from v_discretionary_monthly
                    where month = '2026-10-01'), 0) as spend;
create temp table weekly_before_nov as
  select coalesce((select spend_minor from v_discretionary_weekly
                    where week_start = '2026-11-02'), 0) as spend;

-- FIX-9: a refund of a COMMITTED item must not net against drift.
select t_ins('2026-09-14T12:00+05:30', 1000000, 1000000, 'Travel', 'debit', 'autopost',
             null, (select id from planned_transactions where name = 'Flight home'));
select t_ins('2026-09-15T12:00+05:30', 1000000, 1000000, 'Travel', 'credit', 'manual',
             null, null,
             (select id from transactions where planned_transaction_id is not null
                and amount_minor = 1000000 limit 1));

select t_ins('2026-09-16T12:00+05:30', 50000, 50000, 'Shopping');
select t_ins('2026-09-17T12:00+05:30', 50000, 50000, 'Shopping', 'credit', 'manual',
             null, null,
             (select id from transactions where amount_minor = 50000 and direction = 'debit'));

select t_ins('2026-09-18T12:00+05:30', 100000, 20000, 'Food');
select t_ins('2026-09-19T12:00+05:30', 80000, 80000, 'Misc', 'credit');

insert into _r (line) select chk('week 14 Sep drift = 200.00 only',
           (select spend_minor from v_discretionary_weekly where week_start = '2026-09-14')
             - (select spend from weekly_before),
           20000);

insert into _r (line) select chk('monthly excludes refund of a committed item',
           (select spend_minor from v_discretionary_monthly where month = '2026-09-01')
             - (select spend from monthly_before),
           20000);

insert into _r (line) select chk('settlement credit nets nowhere (monthly)',
           (select spend_minor from v_discretionary_monthly where month = '2026-09-01')
             - (select spend from monthly_before),
           20000);

-- FIX-8: spend outside the goal horizon must not enter a prorated boundary week.

create temp table horizon_before as
  select (select spend_minor from v_discretionary_weekly where week_start = '2026-08-24') pre,
         (select spend_minor from v_discretionary_weekly where week_start = '2026-12-14') post;
select t_ins('2026-08-24T12:00+05:30', 300000, 300000, 'Shopping');
select t_ins('2026-12-20T12:00+05:30', 400000, 400000, 'Shopping');
insert into _r (line) select chk('pre-start spend excluded',
           (select spend_minor from v_discretionary_weekly where week_start = '2026-08-24')
             - (select pre from horizon_before), 0);
insert into _r (line) select chk('post-target spend excluded',
           (select spend_minor from v_discretionary_weekly where week_start = '2026-12-14')
             - (select post from horizon_before), 0);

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
           (select spend_minor from v_discretionary_monthly where month = '2026-10-01')
             - (select spend from monthly_before_oct), 100000);

select t_ins('2026-11-02T00:30+05:30', 60000, 60000, 'Commute');
insert into _r (line) select chk('IST week bucketing',
           (select spend_minor from v_discretionary_weekly where week_start = '2026-11-02')
             - (select spend from weekly_before_nov), 60000);

-- FIX-10: unelapsed weeks contribute nothing to cumulative drift.

insert into _r (line) select chk('future weeks excluded from drift',
           (select count(*) from v_goal_drift where not is_elapsed and cumulative_drift_minor
              <> (select coalesce(sum(week_delta_minor) filter (where is_elapsed), 0)
                  from v_goal_drift)), 0);

insert into _r (line) select chk('a quiet week lowers cumulative drift [invariant 8]',
           (select count(*) from (
              select week_delta_minor as d, cumulative_drift_minor as c,
                     lag(cumulative_drift_minor) over (order by week_start) as prev
              from v_goal_drift where is_elapsed) x
            where prev is not null and d < 0 and c >= prev), 0);

insert into _r (line) select chk('allowance identity matches its own inputs',
           (select allowance_this_week_minor from v_goal_state),
           (select round((baseline_weekly_minor
                          - cumulative_drift_minor * 7.0 / nullif(remaining_days, 0))
                         * days_in_week / 7.0)::bigint from v_goal_state));

-- FIX-2: the Shortcut cannot write a committed-only category.
do $$
begin
  perform t_ins('2026-09-20T12:00+05:30', 1800000, 1800000, 'Rent', 'debit', 'shortcut');
  insert into _r (line) values ('FAIL  shortcut guard did not fire');
exception when others then
  if sqlerrm like '%committed-only%' then
    insert into _r (line) values ('PASS  shortcut guard blocks Rent');
  else raise; end if;
end $$;

create temp table proj_before as select * from v_goal_projection;
insert into planned_transactions (name, account_id, category_id, amount_minor,
                                  direction, expected_on, confidence)
select 'Post-horizon probe', a.id, c.id, 500000, 'debit', date '2027-02-01', 'certain'
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Subscriptions';
insert into _r (line) select chk('post-horizon commitment excluded from projection',
           (select committed_remaining_minor from v_goal_projection)
             - (select committed_remaining_minor from proj_before), 0);

create temp table avg_before as select avg_daily_spend_minor a, completed_days c,
                                       elapsed_days e from v_goal_projection;
select t_ins(to_char((now() at time zone 'Asia/Kolkata')::date, 'YYYY-MM-DD')
               || 'T11:00+05:30', 777700, 777700, 'Shopping');
insert into _r (line) select chk('today does not move the per-day average',
           (select avg_daily_spend_minor from v_goal_projection),
           (select a from avg_before));

insert into _r (line) select chk('completed_days is elapsed_days minus today',
           (select e - c from avg_before), 1);

select t_ins('2026-11-05T12:00+05:30', 250000, 250000, 'Shopping');
insert into _r (line) select chk('projection spend = sum of the weekly view',
           (select discretionary_spent_minor from v_goal_projection),
           (select sum(spend_minor) from v_discretionary_weekly));
insert into _r (line) select chk('projection txn count = sum of the weekly view',
           (select discretionary_txn_count from v_goal_projection),
           (select sum(txn_count) from v_discretionary_weekly));

create temp table _poster_expected (rule_id uuid, due_on date, minor bigint);
create temp table _poster_total_before as
  select coalesce(sum(amount_minor), 0) as minor from transactions
  where source = 'autopost' and recurring_rule_id is not null;
create temp table _pot_left_before as
  select coalesce(sum(left_minor), 0) as minor from v_planned_progress
  where is_pot and name = 'Dinner pot';
do $$
declare r record; due date;
begin
  for r in select * from recurring_rules where is_active and direction = 'debit'
  loop
    due := r.next_due;
    while due <= date '2027-06-30' and (r.until is null or due <= r.until)
    loop
      insert into _poster_expected values (r.id, due, r.amount_minor);
      due := case r.cadence
        when 'monthly' then (due + interval '1 month')::date
        when 'weekly' then due + 7
        when 'yearly' then (due + interval '1 year')::date
      end;
    end loop;
  end loop;
end $$;
select post_due_commitments(date '2027-06-30');
insert into _r (line) select chk('no rule posts after its until date',
  (select count(*) from transactions t join recurring_rules r on r.id = t.recurring_rule_id
   where t.source = 'autopost' and r.until is not null and t.posted_at > r.until), 0);
insert into _r (line) select chk('rent posts 4 times, last on 20 Dec',
  (select count(*) from transactions t join recurring_rules r on r.id = t.recurring_rule_id
   where r.name = 'Rent' and t.source = 'autopost' and t.posted_at <= date '2026-12-20'), 4);
insert into _r (line) select chk('the retired dinner rule never posts again',
  (select count(*) from transactions t join recurring_rules r on r.id = t.recurring_rule_id
   where r.name = 'Dinner plan' and t.source = 'autopost'), 0);
insert into _r (line) select chk('automatic posting leaves a manually drawn pot unchanged',
  (select coalesce(sum(left_minor), 0) from v_planned_progress where is_pot and name = 'Dinner pot'),
  (select minor from _pot_left_before));
insert into _r (line) select chk('the recurring total matches the synthetic schedule',
  (select coalesce(sum(amount_minor), 0) from transactions
   where source = 'autopost' and recurring_rule_id is not null) - (select minor from _poster_total_before),
  (select coalesce(sum(minor), 0) from _poster_expected));
insert into _r (line) select chk('every expected occurrence is posted once at its rule amount',
  (select count(*) from _poster_expected e where
    (select count(*) from transactions t where t.recurring_rule_id = e.rule_id
      and t.posted_at = e.due_on and t.amount_minor = e.minor and t.source = 'autopost') <> 1), 0);

-- FIX-1: opening_balance_as_of is timestamptz, not date. A date anchor truncates to

update accounts set opening_balance_minor = 2000000,
                    opening_balance_as_of = ist(-1, time '20:00');

create temp table bal_before as select (select balance_minor from v_account_balance) b;

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select ist(-1, time '13:00'), 80000, 80000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';
insert into _r (line) select chk('[FIX-1] spend before the anchor is not re-subtracted',
           (select balance_minor from v_account_balance) - (select b from bal_before), 0);

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select ist(-1, time '22:00'), 80000, 80000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';
insert into _r (line) select chk('[FIX-1] spend after the anchor does move the balance',
           (select balance_minor from v_account_balance) - (select b from bal_before), -80000);

-- ── [0012] spend that never touched the bank ────────────────────────────────

create temp table _b as
  select (select balance_minor from v_account_balance) as bank,
         (select coalesce(sum(signed_minor), 0) from v_discretionary_txn) as spend;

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

insert into assets (name, is_liability)
  select 'Splitwise', false
  where not exists (select 1 from assets where name = 'Splitwise');

insert into asset_snapshots (asset_id, as_of, value_minor, taken_at)
  select id, date '2026-09-15', 100000,
         (date '2026-09-16')::timestamp at time zone 'Asia/Kolkata'
  from assets where name = 'Splitwise'
  on conflict (asset_id, as_of) do update
    set value_minor = excluded.value_minor, taken_at = excluded.taken_at;
delete from asset_snapshots s using assets a
  where a.id = s.asset_id and a.name = 'Splitwise' and s.as_of <> date '2026-09-15';

create temp table _pos as
  select (select since_minor from v_splitwise_position) as since,
         (select moves_since from v_splitwise_position) as moves;

insert into _r (line) select chk('[0013] anchor is the newest reading',
  (select confirmed_minor from v_splitwise_position), 100000);
insert into _r (line) select chk('[0013] an ordinary expense moves nothing',
  (select since_minor from v_splitwise_position), (select since from _pos));

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select timestamptz '2026-09-16 13:00:00+05:30', 90000, 30000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';
insert into _r (line) select chk('[0013] you covered others: +600',
  (select since_minor from v_splitwise_position), (select since from _pos) + 60000);

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, affects_balance)
select timestamptz '2026-09-17 13:00:00+05:30', 50000, 50000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app', false;
insert into _r (line) select chk('[0013] their card: -500',
  (select since_minor from v_splitwise_position), (select since from _pos) + 60000 - 50000);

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

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, recurring_rule_id)
select timestamptz '2026-09-20 00:05:00+05:30', 1800000, 1800000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Rent'), 'autopost',
       (select id from recurring_rules where name = 'Rent');
insert into _r (line) select chk('[0013] committed rows never move the position',
  (select since_minor from v_splitwise_position), (select since from _pos) + 70000);

create temp table _bk13 as
  select t_ins('2026-09-14T13:00:00+05:30', 80000, 20000, 'Food', 'debit', 'app') as id;
update transactions set created_at = timestamptz '2026-09-15 09:00:00+05:30'
  where id = (select id from _bk13);
insert into _r (line) select chk('[0013] a row already inside the reading is not recounted',
  (select since_minor from v_splitwise_position), (select since from _pos) + 70000);

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select timestamptz '2026-09-14 13:00:00+05:30', 80000, 20000, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Food'), 'app';
insert into _r (line) select chk('[0013] the same row logged after the reading does count',
  (select since_minor from v_splitwise_position), (select since from _pos) + 70000 + 60000);

insert into _r (line) select chk('[0032] net worth follows the derived position',
  (select assets_minor from v_net_worth),
  (select expected_minor from v_splitwise_position));

-- ── [0014] being paid back, into the bank or in cash ────────────────────────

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

delete from asset_snapshots s using assets a
  where a.id = s.asset_id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, taken_at)
  select id, (now() at time zone 'Asia/Kolkata')::date - 2, 100000, now() - interval '2 days'
  from assets where name = 'Splitwise';

create temp table _s as
  select (select balance_minor from v_account_balance) as bank,
         (select expected_minor from v_splitwise_position) as pos;

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, settles_split)
select now() - interval '30 minutes', 61500, 0, 'credit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Misc'), 'app', false;

insert into _r (line) select chk('[0015] money in raises the bank',
  (select balance_minor from v_account_balance), (select bank from _s) + 61500);
insert into _r (line) select chk('[0015] money in leaves the position alone',
  (select expected_minor from v_splitwise_position), (select pos from _s));

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, settles_split)
select now() - interval '20 minutes', 50000, 0, 'credit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Misc'), 'app', true;

insert into _r (line) select chk('[0015] a settlement raises the bank too',
  (select balance_minor from v_account_balance), (select bank from _s) + 61500 + 50000);
insert into _r (line) select chk('[0015] a settlement lowers what you are owed',
  (select expected_minor from v_splitwise_position), (select pos from _s) - 50000);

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

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source)
select now() - interval '10 minutes', 128675, 128675, 'debit',
       (select id from accounts limit 1),
       (select id from categories where name = 'Shopping'), 'app';

create temp table _t as
  select id, (select coalesce(sum(signed_minor), 0) from v_discretionary_txn) as spend
  from transactions where amount_minor = 128675;

update transactions set amount_minor = 0, my_share_minor = 0 where id = (select id from _t);

insert into _r (line) select chk('[0017] amount can be corrected to zero',
  (select amount_minor from transactions where id = (select id from _t)), 0);
insert into _r (line) select chk('[0017] zeroing gives the allowance back',
  (select coalesce(sum(signed_minor), 0) from v_discretionary_txn),
  (select spend from _t) - 128675);

do $$
declare fired boolean := false;
begin
  begin
    update transactions set amount_minor = -100 where id = (select id from _t);
  exception when check_violation then fired := true;
  end;
  insert into _r (line) select chk('[0017] a negative amount is still refused', fired::int, 1);
end $$;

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

create temp table _moved as select moved_since_minor as m from v_reconciliation;

insert into _r (line) select chk('[0018] the delta is actual less derived',
  (select checked_delta_minor from v_reconciliation), 500000);
insert into _r (line) select chk('[0018] confirming did not move the balance',
  (select derived_minor from v_reconciliation), (select derived_minor from _bank));

select t_ins((now() - interval '30 minutes')::text, 120000, 120000, 'Food');

insert into _r (line) select chk('[0018] a debit since the reading is counted',
  (select moved_since_minor from v_reconciliation), (select m from _moved) - 120000);
insert into _r (line) select chk('[0018] and the derived balance falls with it',
  (select derived_minor from v_reconciliation), (select derived_minor from _bank) - 120000);
insert into _r (line) select chk('[0018] the reading itself does not move',
  (select checked_actual_minor from v_reconciliation),
  (select derived_minor from _bank) + 500000);

do $$
declare tid uuid;
begin
  tid := t_ins((now() - interval '20 minutes')::text, 50000, 50000, 'Food');
  update transactions set affects_balance = false where transactions.id = tid;
end $$;

insert into _r (line) select chk('[0018] a friend-paid row moves nothing here',
  (select moved_since_minor from v_reconciliation), (select m from _moved) - 120000);

select t_ins((now() + interval '2 days')::text, 90000, 90000, 'Food');

insert into _r (line) select chk('[0018] a future-dated row is not movement yet',
  (select moved_since_minor from v_reconciliation), (select m from _moved) - 120000);
insert into _r (line) select chk('[0018] nor is it in the balance yet',
  (select derived_minor from v_reconciliation), (select derived_minor from _bank) - 120000);

select t_ins((now() - interval '3 hours')::text, 30000, 30000, 'Food');

insert into _r (line) select chk('[0018] a backdated row still moves the balance',
  (select derived_minor from v_reconciliation),
  (select derived_minor from _bank) - 120000 - 30000);
insert into _r (line) select chk('[0018] but is not movement since the reading',
  (select moved_since_minor from v_reconciliation), (select m from _moved) - 120000);

insert into balance_reconciliations (account_id, as_of, actual_minor, derived_minor)
select account_id, now(), derived_minor, derived_minor from _bank;

insert into _r (line) select chk('[0018] the newest reading wins',
  (select checked_delta_minor from v_reconciliation), 0);
insert into _r (line) select chk('[0018] and the earlier one is kept',
  (select count(*) from balance_reconciliations), 2);

-- ── [0019] the anchor is an instant, not a day ──────────────────────────────

delete from asset_snapshots s using assets a
  where a.id = s.asset_id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, taken_at)
  select id, (now() at time zone 'Asia/Kolkata')::date, 100000, now() - interval '1 hour'
  from assets where name = 'Splitwise';

create temp table _tk as select since_minor s from v_splitwise_position;

select t_ins((now() - interval '30 minutes')::text, 37500, 0, 'Misc');

insert into _r (line) select chk('[0019] a row logged after the reading counts',
  (select since_minor from v_splitwise_position), (select s from _tk) + 37500);
insert into _r (line) select chk('[0019] and it reaches the expected figure',
  (select expected_minor from v_splitwise_position), 100000 + (select s from _tk) + 37500);

create temp table _tk_pre as
  select t_ins((now() - interval '3 hours')::text, 20000, 0, 'Misc') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _tk_pre);

insert into _r (line) select chk('[0019] a row logged before it does not',
  (select since_minor from v_splitwise_position), (select s from _tk) + 37500);

-- ── [0021] correcting an already-anchored row moves the position by the CHANGE ──

create temp table _tk2 as
  select t_ins((now() - interval '10 days')::text, 64000, 32000, 'Food') as id;

create temp table _tk3 as select since_minor s from v_splitwise_position;

insert into _r (line) select chk('[0021] a backdated row is not counted yet',
  (select since_minor from v_splitwise_position), (select s from _tk3));

update transactions set amount_minor = 61800, my_share_minor = 30900
  where id = (select id from _tk2);

insert into _r (line) select chk('[0021] correcting it moves the position by the change, not the new value',
  (select since_minor from v_splitwise_position), (select s from _tk3) - 1100);

update transactions set amount_minor = 60000, my_share_minor = 30000
  where id = (select id from _tk2);

insert into _r (line) select chk('[0021] a second edit telescopes to the original value',
  (select since_minor from v_splitwise_position), (select s from _tk3) - 2000);

create temp table _tk5 as
  select t_ins((now() - interval '30 minutes')::text, 30000, 10000, 'Food') as id;
create temp table _tk6 as select since_minor s from v_splitwise_position;
update transactions set amount_minor = 30000, my_share_minor = 20000
  where id = (select id from _tk5);
insert into _r (line) select chk('[0021] a post-anchor row uses only its current value after an edit',
  (select since_minor from v_splitwise_position), (select s from _tk6) - 10000);

-- ── [0025] the derived side of a snapshot, and [0021] surviving beside it ───

delete from asset_snapshots s using assets a
  where s.asset_id = a.id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
select a.id, (now() at time zone 'Asia/Kolkata')::date, 100000, 120000,
       now() - interval '2 hours'
from assets a where a.name = 'Splitwise';

create temp table _d1 as
  select expected_minor e, gap_minor g, since_minor s from v_splitwise_position;

insert into _r (line) select chk('[0025] the derivation, not the reading, is the base',
  (select e from _d1) - (select s from _d1), 120000);

insert into _r (line) select chk('[0025] a disagreement survives the save',
  (select g from _d1), (select e from _d1) - 100000);

create temp table _d2 as
  select t_ins((now() - interval '6 days')::text, 80000, 80000, 'Food') as id;
update transactions set my_share_minor = 30000 where id = (select id from _d2);

insert into _r (line) select chk('[0025] an edit to an anchored row still moves the position [0021]',
  (select expected_minor from v_splitwise_position), (select e from _d1) + 50000);

-- ── [0032] the reading's disagreement, separated from what came after it ────

insert into _r (line) select chk('[0032] unexplained is the reading''s own disagreement',
  (select unexplained_minor from v_splitwise_position), 20000);

insert into _r (line) select chk('[0032] logging a row does not grow unexplained',
  (select unexplained_minor from v_splitwise_position),
  (select g - s from _d1));

insert into _r (line) select chk('[0032] gap is unexplained plus since',
  (select gap_minor from v_splitwise_position),
  (select unexplained_minor + since_minor from v_splitwise_position));

-- ── [0029] a row logged after the reading counts, whatever its date ────────

delete from asset_snapshots s using assets a
  where s.asset_id = a.id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
select a.id, (now() at time zone 'Asia/Kolkata')::date, 100000, 100000,
       now() - interval '1 hour'
from assets a where a.name = 'Splitwise';

create temp table _bk0 on commit drop as select since_minor s from v_splitwise_position;

create temp table _bk1 on commit drop as
  select t_ins((now() - interval '10 days')::text, 90000, 30000, 'Food') as id;

insert into _r (line) select chk('[0029] a backdated row logged after the reading counts',
  (select since_minor from v_splitwise_position), (select s from _bk0) + 60000);

update transactions set my_share_minor = 20000 where id = (select id from _bk1);

insert into _r (line) select chk('[0029] editing it swaps the value rather than stacking',
  (select since_minor from v_splitwise_position), (select s from _bk0) + 70000);

create temp table _bk2 on commit drop as
  select t_ins((now() - interval '12 days')::text, 50000, 10000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _bk2);

insert into _r (line) select chk('[0029] a row already inside the reading still does not count',
  (select since_minor from v_splitwise_position), (select s from _bk0) + 70000);

update transactions set my_share_minor = 5000 where id = (select id from _bk2);

insert into _r (line) select chk('[0029] but an edit to it still counts by the change [0021]',
  (select since_minor from v_splitwise_position), (select s from _bk0) + 75000);

-- ── [0022] the app may carry a commitment link; the Shortcut still cannot ───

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
    select now(), 4800000, 4800000, 'credit', 'app', (select id from accounts limit 1),
           (select id from categories where name = 'Misc'),
           (select id from recurring_rules where name = 'Stipend');
  exception when others then fired := true;
  end;
  insert into _r (line) select chk('[income-link-fix] app CAN link a received credit to its income rule',
    fired::int, 0);
end $$;

-- ── [income-link-fix] received income is matched by link, not category ─────

insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, next_due, is_active)
select 'TEST Income', a.id, c.id, 50000, 'credit', 'monthly', '2026-09-15', true
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc';

create temp table _inc as select income_remaining_count as n from v_goal_projection;

select t_ins((now())::text, 50000, 50000, 'Misc', 'credit');
insert into _r (line) select chk('[income-link-fix] an unlinked Misc credit leaves income_remaining alone',
  (select income_remaining_count from v_goal_projection), (select n from _inc));

insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                          account_id, category_id, recurring_rule_id)
select timestamptz '2026-09-15 12:00:00+05:30', 50000, 50000, 'credit', 'app',
       (select id from accounts limit 1), (select id from categories where name = 'Misc'),
       (select id from recurring_rules where name = 'TEST Income');
insert into _r (line) select chk('[income-link-fix] a linked credit excludes its own occurrence',
  (select income_remaining_count from v_goal_projection), (select n from _inc) - 1);

-- ── [0024] rec_out/rec_in step by the rule's own cadence, not a flat month ──

create temp table _rec_before as
  select committed_remaining_minor, committed_remaining_count from v_goal_projection;

insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, next_due, is_active)
select 'TEST Weekly Commitment', a.id, c.id, 10000, 'debit', 'weekly', '2026-09-07', true
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc';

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

insert into _r (line) select chk(
  '[0024] a closed week''s prorated baseline is unaffected by a later goal_changes row',
  (select count(*) from v_goal_drift d join _drift_before b using (week_start)
    where d.prorated_baseline_minor <> b.prorated_baseline_minor), 0);
insert into _r (line) select chk(
  '[0024] a closed week''s cumulative drift is unaffected by a later goal_changes row',
  (select count(*) from v_goal_drift d join _drift_before b using (week_start)
    where d.cumulative_drift_minor <> b.cumulative_drift_minor), 0);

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

insert into _r (line) select chk(
  '[0024] pool_total moves only by the new baseline''s share of days from today onward',
  (abs((select pool_total_minor from v_goal_projection) - (select pool_total_minor from _pool_before)
       - (select round(5000::numeric
                       * (g.target_date - greatest(g.start_date, s.today) + 1) / 7.0)::bigint
            from goals g, v_goal_state s where g.is_primary)) <= 1)::int,
  1);

-- ── [0027] a pot is a ceiling drawn down in parts ──────────────────────────

create temp table _pot_before on commit drop as
  select committed_remaining_minor c, committed_remaining_count n from v_goal_projection;

create temp table _pot on commit drop as
with ins as (
  insert into planned_transactions
    (name, account_id, category_id, amount_minor, direction, expected_on, is_pot)
  select 'Test pot', a.id, c.id, 300000, 'debit',
         (select target_date from goals where is_primary), true
  from accounts a, categories c
  where a.name = 'Demo bank' and c.name = 'Dinner'
  returning id
)
select id from ins;

insert into _r (line) select chk('[0027] an untouched pot commits its whole ceiling',
  (select committed_remaining_minor from v_goal_projection) - (select c from _pot_before),
  300000);

create temp table _pot_drift on commit drop as
  select cumulative_drift_minor d, allowance_this_week_minor a from v_goal_state;

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, planned_transaction_id)
select ist(0, time '13:00'), 120000, 120000, 'debit', a.id, c.id, 'app', (select id from _pot)
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Dinner';

insert into _r (line) select chk('[0027] drawing on a pot leaves only the remainder committed',
  (select committed_remaining_minor from v_goal_projection) - (select c from _pot_before),
  180000);
insert into _r (line) select chk('[0027] a pot payment does not touch drift',
  (select cumulative_drift_minor from v_goal_state), (select d from _pot_drift));
insert into _r (line) select chk('[0027] a pot payment does not touch the allowance',
  (select allowance_this_week_minor from v_goal_state), (select a from _pot_drift));

insert into _r (line) select chk('[0027] v_planned_progress reports what is left',
  (select left_minor from v_planned_progress where id = (select id from _pot)), 180000);
insert into _r (line) select chk('[0027] and what has been drawn',
  (select drawn_minor from v_planned_progress where id = (select id from _pot)), 120000);

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, planned_transaction_id)
select ist(0, time '14:00'), 250000, 250000, 'debit', a.id, c.id, 'app', (select id from _pot)
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Dinner';

insert into _r (line) select chk('[0027] an overdrawn pot commits nothing, never a negative',
  (select committed_remaining_minor from v_goal_projection) - (select c from _pot_before), 0);
insert into _r (line) select chk('[0027] the overshoot is reported rather than netted',
  (select over_minor from v_planned_progress where id = (select id from _pot)), 70000);
insert into _r (line) select chk('[0027] an emptied pot stops being counted as an item',
  (select committed_remaining_count from v_goal_projection) - (select n from _pot_before), 0);

create temp table _pot_poster on commit drop as
  select count(*) c from transactions where planned_transaction_id = (select id from _pot);
select post_due_commitments(date '2027-06-30');
insert into _r (line) select chk('[0027] the auto-poster does not post a pot',
  (select count(*) from transactions where planned_transaction_id = (select id from _pot)),
  (select c from _pot_poster));
insert into _r (line) select chk('[0027] and leaves it unposted',
  (select count(*) from planned_transactions where id = (select id from _pot) and not posted), 1);

-- ── [0034] scheduled items and one-offs are paid by hand ───────────────────

create temp table _due_planned on commit drop as
with ins as (
  insert into planned_transactions
    (name, account_id, category_id, amount_minor, direction, expected_on)
  select 'Test due bill', a.id, c.id, 150000, 'debit', (now() at time zone 'Asia/Kolkata')::date - 1
  from accounts a, categories c
  where a.name = 'Demo bank' and c.name = 'Misc'
  returning id
)
select id from ins;

select post_due_commitments((now() at time zone 'Asia/Kolkata')::date);

insert into _r (line) select chk('[0034] the poster leaves a due planned row unposted',
  (select count(*) from planned_transactions
    where id = (select id from _due_planned) and not posted), 1);
insert into _r (line) select chk('[0034] and writes no transaction against it',
  (select count(*) from transactions
    where planned_transaction_id = (select id from _due_planned)), 0);

-- ── [0035] the stipend lands on the last working day ───────────────────────

insert into _r (line) select chk('[0035] last working day: Wed 30 Sep 2026 is itself',
  last_working_day(date '2026-09-15') - date '2026-09-30', 0);
insert into _r (line) select chk('[0035] last working day: Oct 2026 ends on a Saturday, so Fri 30 Oct',
  last_working_day(date '2026-10-01') - date '2026-10-30', 0);
insert into _r (line) select chk('[0035] last working day: Mon 30 Nov 2026 is itself',
  last_working_day(date '2026-11-30') - date '2026-11-30', 0);
insert into _r (line) select chk('[0035] last working day: a month ending on a Sunday steps back two',
  last_working_day(date '2026-05-10') - date '2026-05-29', 0);
insert into _r (line) select chk('[0035] the Stipend rule carries the pay rule',
  (select count(*) from recurring_rules
    where name = 'Stipend' and direction = 'credit' and pay_rule = 'last_working_day'), 1);

update recurring_rules set is_active = false where direction = 'credit';
create temp table _lwd on commit drop as
  select last_working_day((date_trunc('month', now() at time zone 'Asia/Kolkata')
                           + interval '1 month')::date) as d;
insert into recurring_rules (name, account_id, category_id, amount_minor, direction,
                             cadence, day_of_month, next_due, is_active, pay_rule)
select 'Test LWD', a.id, c.id, 100000, 'credit', 'monthly', 1,
       (select (date_trunc('month', now() at time zone 'Asia/Kolkata') + interval '1 month')::date),
       true, 'last_working_day'
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Stipend';

insert into _r (line) select chk('[0035] balance_on: the day before it lands, no income',
  (select income_minor from balance_on((select d from _lwd) - 1)), 0);
insert into _r (line) select chk('[0035] balance_on: on the day itself, the income is counted',
  (select income_minor from balance_on((select d from _lwd))), 100000);

-- ── [0028] the replayed baseline must agree with the live one ──────────────

insert into _r (line) select chk('[0028] the history replay ends at the live baseline',
  (select baseline_weekly_minor from v_goal_baseline_history
    order by period_start desc limit 1),
  (select baseline_weekly_minor from goals where is_primary));

do $$
declare fired boolean := false;
begin
  begin
    insert into goal_changes (goal_id, old_target_minor, new_target_minor,
                              old_target_date, new_target_date,
                              old_baseline_weekly_minor, new_baseline_weekly_minor,
                              reason, effective_at, applied)
    select gc.goal_id, gc.old_target_minor, gc.new_target_minor,
           gc.old_target_date, gc.new_target_date,
           gc.new_baseline_weekly_minor, gc.new_baseline_weekly_minor + 100,
           'TEST regression: a second row at the same instant', gc.effective_at, true
    from goal_changes gc order by gc.effective_at desc limit 1;
  exception when unique_violation then fired := true;
  end;
  insert into _r (line) select chk('[0028] two changes to one goal cannot share an instant',
    fired::int, 1);
end $$;

-- ── [0036] a scheduled one-off's amount can be redecided, and is logged ────

create temp table _t36 on commit drop as
with ins as (
  insert into planned_transactions
    (name, account_id, category_id, amount_minor, direction, expected_on, is_pot)
  select v.n, a.id, c.id, v.amt, 'debit', v.d, v.pot
  from accounts a, categories c,
       (values
         ('Test bill Oct', 100000::bigint, (select target_date from goals where is_primary) - 20, false),
         ('Test bill Nov', 100000::bigint, (select target_date from goals where is_primary) - 10, false),
         ('Test late Jan',  50000::bigint, (select target_date from goals where is_primary) + 30, false),
         ('Test same',      20000::bigint, (select target_date from goals where is_primary) - 5,  false),
         ('Test pot guard', 90000::bigint, (select target_date from goals where is_primary),      true),
         ('Test mix Oct',   70000::bigint, (select target_date from goals where is_primary) - 15, false),
         ('Test mix Nov',   70000::bigint, (select target_date from goals where is_primary) - 8,  false),
         ('Test mix Jan',   70000::bigint, (select target_date from goals where is_primary) + 30, false),
         ('Test held',     100000::bigint, (select target_date from goals where is_primary) - 3,  false)
       ) v(n, amt, d, pot)
  where a.name = 'Demo bank' and c.name = 'Misc'
  returning id, name
)
select id, name from ins;

create temp table _b36 on commit drop as select
  (select baseline_weekly_minor from goals where is_primary)           as b,
  (select count(*) from goal_changes)                                  as gc,
  (select allowance_this_week_minor from v_goal_state)                 as al,
  (select cumulative_drift_minor from v_goal_state)                    as dr,
  (select committed_remaining_minor from v_goal_projection)            as cr,
  (select balance_minor from v_account_balance)                        as bal;

create temp table _c1 on commit drop as
  select * from change_planned_amount(
    (select id from _t36 where name = 'Test bill Oct'), 1347.29, null, false, true);

insert into _r (line) select chk('[0036] 1347.29 is exactly 134729 paise',
  (select amount_minor from planned_transactions
    where id = (select id from _t36 where name = 'Test bill Oct')), 134729);
insert into _r (line) select chk('[0036] "and the later ones" changed the matching sibling too',
  (select amount_minor from planned_transactions
    where id = (select id from _t36 where name = 'Test bill Nov')), 134729);
insert into _r (line) select chk('[0036] both changes are logged, in one batch',
  (select count(distinct batch_id) * 10 + count(*) from committed_amount_changes
    where planned_transaction_id in (select id from _t36 where name like 'Test bill%')), 12);
insert into _r (line) select chk('[0036] the log keeps the old amount and the new one',
  (select old_minor * 1000000 + new_minor from committed_amount_changes
    where planned_transaction_id = (select id from _t36 where name = 'Test bill Oct')),
  100000::bigint * 1000000 + 134729);
insert into _r (line) select chk('[0036] a change left alone is logged as not moving the baseline',
  (select count(*) from committed_amount_changes
    where planned_transaction_id in (select id from _t36 where name like 'Test bill%')
      and not baseline_moved), 2);
insert into _r (line) select chk('[0036] ...and the baseline did not move',
  (select baseline_weekly_minor from goals where is_primary), (select b from _b36));
insert into _r (line) select chk('[0036] ...and no goal_changes row was written',
  (select count(*) from goal_changes), (select gc from _b36));
insert into _r (line) select chk('[0036] ...and the allowance did not move',
  (select allowance_this_week_minor from v_goal_state), (select al from _b36));
insert into _r (line) select chk('[0036] ...and drift did not move',
  (select cumulative_drift_minor from v_goal_state), (select dr from _b36));
insert into _r (line) select chk('[0036] the money is still committed: committed_remaining rose by both changes',
  (select committed_remaining_minor from v_goal_projection) - (select cr from _b36), 2 * 34729);

update planned_transactions set amount_minor = 123456
  where id = (select id from _t36 where name = 'Test bill Nov');
insert into _r (line) select chk('[0036] a sibling on a different amount is not a sibling',
  (select count(*) from planned_siblings((select id from _t36 where name = 'Test bill Oct'))), 0);
update planned_transactions set amount_minor = 134729
  where id = (select id from _t36 where name = 'Test bill Nov');

create temp table _b36b on commit drop as select
  (select baseline_weekly_minor from goals where is_primary) as b,
  (select count(*) from goal_changes)                        as gc,
  (select remaining_days from v_goal_state)                  as rem;
create temp table _c3 on commit drop as
  select * from change_planned_amount(
    (select id from _t36 where name = 'Test bill Oct'), 1500.00, null, true, false);

insert into _r (line) select chk('[0036] asked to, the baseline falls by the change over the remaining days',
  (select baseline_weekly_minor from goals where is_primary),
  (select b - round((150000 - 134729) * 7.0 / rem)::bigint from _b36b));
insert into _r (line) select chk('[0036] ...and exactly one goal_changes row records it',
  (select count(*) from goal_changes) - (select gc from _b36b), 1);
insert into _r (line) select chk('[0036] ...and the log row says so, with both baselines',
  (select (baseline_moved and old_baseline_minor = (select b from _b36b)
           and new_baseline_minor = (select baseline_weekly_minor from goals where is_primary))::int
   from committed_amount_changes
   where planned_transaction_id = (select id from _t36 where name = 'Test bill Oct')
   order by changed_at desc limit 1), 1);
insert into _r (line) select chk('[0036] ...and the baseline history still ends at the live baseline [0028]',
  (select baseline_weekly_minor from v_goal_baseline_history order by period_start desc limit 1),
  (select baseline_weekly_minor from goals where is_primary));

create temp table _b36c on commit drop as select
  (select baseline_weekly_minor from goals where is_primary) as b,
  (select count(*) from goal_changes)                        as gc;
create temp table _c4 on commit drop as
  select * from change_planned_amount(
    (select id from _t36 where name = 'Test late Jan'), 600.00, null, true, false);
insert into _r (line) select chk('[0036] a row past target_date never moves the baseline, even when asked',
  (select (baseline_weekly_minor = (select b from _b36c))::int from goals where is_primary), 1);
insert into _r (line) select chk('[0036] ...and writes no goal_changes row',
  (select count(*) from goal_changes), (select gc from _b36c));
insert into _r (line) select chk('[0036] ...but is still logged',
  (select count(*) from committed_amount_changes
    where planned_transaction_id = (select id from _t36 where name = 'Test late Jan')
      and not baseline_moved), 1);

create temp table _b36d on commit drop as select
  (select balance_minor from v_account_balance)         as bal,
  (select allowance_this_week_minor from v_goal_state)  as al,
  (select cumulative_drift_minor from v_goal_state)     as dr,
  (select spent_this_week_minor from v_goal_state)      as sw,
  (select discretionary_spent_minor from v_goal_projection) as ds;
create temp table _c5 on commit drop as
  select * from change_planned_amount(
    (select id from _t36 where name = 'Test bill Nov'), 1400.00,
    now() - interval '1 minute', false, false);
insert into _r (line) select chk('[0036] posting writes the transaction at the NEW amount',
  (select amount_minor * 10 + (my_share_minor = amount_minor)::int from transactions
    where planned_transaction_id = (select id from _t36 where name = 'Test bill Nov')),
  140000 * 10 + 1);
insert into _r (line) select chk('[0036] ...and marks the planned row posted',
  (select count(*) from planned_transactions
    where id = (select id from _t36 where name = 'Test bill Nov') and posted), 1);
insert into _r (line) select chk('[0036] ...and the bank falls by what was paid',
  (select bal from _b36d) - (select balance_minor from v_account_balance), 140000);

insert into _r (line) select chk('[0036] ...and it is committed: it adds nothing to this week''s spend',
  (select spent_this_week_minor from v_goal_state), (select sw from _b36d));
insert into _r (line) select chk('[0036] ...nor to discretionary spend in the projection',
  (select discretionary_spent_minor from v_goal_projection), (select ds from _b36d));
insert into _r (line) select chk('[0036] ...and the row is not in the discretionary view at all',
  (select count(*) from v_discretionary_txn
    where id in (select id from transactions
                  where planned_transaction_id = (select id from _t36 where name = 'Test bill Nov'))), 0);
insert into _r (line) select chk('[0036] ...and allowance and drift do not move',
  (select (allowance_this_week_minor = (select al from _b36d)
           and cumulative_drift_minor = (select dr from _b36d))::int from v_goal_state), 1);
insert into _r (line) select chk('[0036] ...and the log row records it was posted with the change',
  (select posted_with_change::int from committed_amount_changes
    where planned_transaction_id = (select id from _t36 where name = 'Test bill Nov')
    order by changed_at desc limit 1), 1);

create temp table _c6 on commit drop as
  select * from change_planned_amount(
    (select id from _t36 where name = 'Test same'), 200.00,
    now() - interval '1 minute', false, false);
insert into _r (line) select chk('[0036] an unchanged amount writes no log row',
  (select count(*) from committed_amount_changes
    where planned_transaction_id = (select id from _t36 where name = 'Test same')), 0);
insert into _r (line) select chk('[0036] ...but still posts, at the planned amount',
  (select amount_minor from transactions
    where planned_transaction_id = (select id from _t36 where name = 'Test same')), 20000);

create temp table _c8 on commit drop as
  select * from change_planned_amount(
    (select id from _t36 where name = 'Test mix Oct'), 800.00, null, true, true);
insert into _r (line) select chk('[0036] a mixed batch changed all three rows',
  (select rows_changed from _c8), 3);
insert into _r (line) select chk('[0036] ...only the in-horizon rows are flagged as moving the baseline',
  (select count(*) from committed_amount_changes
    where planned_transaction_id in (select id from _t36 where name like 'Test mix%')
      and baseline_moved), 2);
insert into _r (line) select chk('[0036] ...and the past-horizon one is logged but not flagged',
  (select count(*) from committed_amount_changes
    where planned_transaction_id = (select id from _t36 where name = 'Test mix Jan')
      and not baseline_moved), 1);
insert into _r (line) select chk('[0036] ...and the delta counted only the two in-horizon rows',
  (select delta_in_horizon_minor from _c8), 2 * (80000 - 70000));

insert into _r (line) select chk('[0036] an untouched row is held at its whole amount',
  planned_baseline_held((select id from _t36 where name = 'Test held')), 100000);
create temp table _c9a on commit drop as
  select * from change_planned_amount(
    (select id from _t36 where name = 'Test held'), 1300.00, null, false, false);
insert into _r (line) select chk('[0036] a change left alone is not held: the baseline never gave it up',
  planned_baseline_held((select id from _t36 where name = 'Test held')), 100000);
create temp table _c9b on commit drop as
  select * from change_planned_amount(
    (select id from _t36 where name = 'Test held'), 1500.00, null, true, false);
insert into _r (line) select chk('[0036] a change that moved the baseline is held, on top of the original',
  planned_baseline_held((select id from _t36 where name = 'Test held')), 100000 + 20000);

insert into _r (line) select chk('[0036] a month is stripped from the end of a name',
  (planned_stem('Shared rental Sep') || '|' || planned_stem('Rent December') || '|'
     || planned_stem('Mobile #3 Sept 2026') = 'Shared rental|Rent|Mobile #3')::int, 1);
insert into _r (line) select chk('[0036] a word that merely begins with a month is kept',
  (planned_stem('Gift for Sam') || '|' || planned_stem('Trip to Mars') || '|'
     || planned_stem('Doctor Decathlon')
     = 'Gift for Sam|Trip to Mars|Doctor Decathlon')::int, 1);

do $$
declare
  refused int := 0;
  pot_id uuid := (select id from planned_transactions where name = 'Test pot guard');
  posted_id uuid := (select id from planned_transactions where name = 'Test bill Nov');
  live_id uuid := (select id from planned_transactions where name = 'Test bill Oct');
begin
  begin perform change_planned_amount(pot_id, 100.00);    exception when others then refused := refused + 1; end;
  begin perform change_planned_amount(posted_id, 100.00); exception when others then refused := refused + 1; end;
  begin perform change_planned_amount(live_id, 0);        exception when others then refused := refused + 1; end;
  begin perform change_planned_amount(live_id, 12.345);   exception when others then refused := refused + 1; end;
  insert into _r (line) select chk('[0036] a pot, a posted row, zero and a third decimal are all refused',
    refused, 4);
end $$;

-- ── [0037] a committed item can be paid through Splitwise ──────────────────

create temp table _t37 on commit drop as
with ins as (
  insert into planned_transactions
    (name, account_id, category_id, amount_minor, direction, expected_on, is_pot, splitwise_payable)
  select v.n, a.id, c.id, v.amt, 'debit', v.d, v.pot, v.sw
  from accounts a, categories c,
       (values
         ('Test sw bill',   30000::bigint, (select target_date from goals where is_primary) - 4, false, true),
         ('Test sw bill2',  30000::bigint, (select target_date from goals where is_primary) - 3, false, true),
         ('Test plain bill',30000::bigint, (select target_date from goals where is_primary) - 2, false, false),
         ('Test sw pot',   100000::bigint, (select target_date from goals where is_primary),     true,  true)
       ) v(n, amt, d, pot, sw)
  where a.name = 'Demo bank' and c.name = 'Misc'
  returning id, name
)
select id, name from ins;

create temp table _b37 on commit drop as select
  (select balance_minor from v_account_balance)                  as bal,
  (select expected_minor from v_splitwise_position)              as pos,
  (select spent_this_week_minor from v_goal_state)               as sw,
  (select discretionary_spent_minor from v_goal_projection)      as ds,
  (select allowance_this_week_minor from v_goal_state)           as al,
  (select cumulative_drift_minor from v_goal_state)              as dr;

create temp table _c37 on commit drop as
  select * from change_planned_amount(
    (select id from _t37 where name = 'Test sw bill'), 300.00,
    now() - interval '1 minute', false, false, true);

insert into _r (line) select chk('[0037] posted on Splitwise, the row is your share and does not touch the bank',
  (select (amount_minor = 30000 and my_share_minor = 30000 and not affects_balance)::int
   from transactions where planned_transaction_id = (select id from _t37 where name = 'Test sw bill')), 1);
insert into _r (line) select chk('[0037] ...so the bank balance does not move',
  (select balance_minor from v_account_balance), (select bal from _b37));
insert into _r (line) select chk('[0037] ...and the Splitwise position falls by the share',
  (select expected_minor from v_splitwise_position) - (select pos from _b37), -30000);
insert into _r (line) select chk('[0037] ...and it is committed: no spend, no allowance, no drift',
  (select (spent_this_week_minor = (select sw from _b37)
           and allowance_this_week_minor = (select al from _b37)
           and cumulative_drift_minor = (select dr from _b37))::int from v_goal_state), 1);
insert into _r (line) select chk('[0037] ...nor discretionary spend in the projection',
  (select discretionary_spent_minor from v_goal_projection), (select ds from _b37));
insert into _r (line) select chk('[0037] ...and the planned row is marked posted',
  (select count(*) from planned_transactions
    where id = (select id from _t37 where name = 'Test sw bill') and posted), 1);

create temp table _b37p on commit drop as select
  (select balance_minor from v_account_balance)     as bal,
  (select expected_minor from v_splitwise_position) as pos;
insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, planned_transaction_id, affects_balance)
select now() - interval '1 minute', 25000, 25000, 'debit', a.id, c.id, 'app',
       (select id from _t37 where name = 'Test sw pot'), false
from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc';
insert into _r (line) select chk('[0037] a pot payment on Splitwise still counts against the pot',
  (select drawn_minor from v_planned_progress where id = (select id from _t37 where name = 'Test sw pot')), 25000);
insert into _r (line) select chk('[0037] ...without moving the bank',
  (select balance_minor from v_account_balance), (select bal from _b37p));
insert into _r (line) select chk('[0037] ...and moves the position by it',
  (select expected_minor from v_splitwise_position) - (select pos from _b37p), -25000);
insert into _r (line) select chk('[0037] the view tells the sheet which pots are shareable',
  (select splitwise_payable::int from v_planned_progress where id = (select id from _t37 where name = 'Test sw pot')), 1);

do $$
declare
  refused int := 0;
  plain_id uuid := (select id from planned_transactions where name = 'Test plain bill');
  sw_id    uuid := (select id from planned_transactions where name = 'Test sw bill2');
begin
  begin perform change_planned_amount(plain_id, 300.00, now() - interval '1 minute', false, false, true);
        exception when others then refused := refused + 1; end;
  begin perform change_planned_amount(sw_id, 300.00, null, false, false, true);
        exception when others then refused := refused + 1; end;
  insert into _r (line) select chk('[0037] Splitwise is refused for an item that is not shareable, and without a posting',
    refused, 2);
end $$;

insert into _r (line) select chk('[0037] every Shared rental row is shareable',
  (select count(*) from planned_transactions where name like 'Shared rental%' and not splitwise_payable), 0);

insert into _r (line) select chk('[0037] a Dinner pot, if there is one, is shareable',
  (select count(*) from planned_transactions where is_pot and name = 'Dinner pot' and not splitwise_payable), 0);
insert into _r (line) select chk('[0037] nothing else is',
  (select count(*) from planned_transactions
    where splitwise_payable and name not like 'Shared rental%' and name <> 'Dinner pot'
      and name not like 'Test%'), 0);

-- ── [0038] deleting a payment says what happens to its commitment ──────────

create temp table _t38 on commit drop as
with ins as (
  insert into planned_transactions
    (name, account_id, category_id, amount_minor, direction, expected_on, is_pot, posted)
  select v.n, a.id, c.id, v.amt, 'debit', v.d, v.pot, v.posted
  from accounts a, categories c,
       (values
         ('Test pay A',     50000::bigint, (select target_date from goals where is_primary) - 9, false, true),
         ('Test pay B',     50000::bigint, (select target_date from goals where is_primary) - 8, false, true),
         ('Test pay pot',  100000::bigint, (select target_date from goals where is_primary),     true,  false),
         ('Test pay two',   50000::bigint, (select target_date from goals where is_primary) - 7, false, true),
         ('Test orphan',    60000::bigint, (select target_date from goals where is_primary) - 6, false, true),
         ('Test pay late',  40000::bigint, (select target_date from goals where is_primary) + 20, false, true),
         ('Test pay edit', 100000::bigint, (select target_date from goals where is_primary) - 5, false, false)
       ) v(n, amt, d, pot, posted)
  where a.name = 'Demo bank' and c.name = 'Misc'
  returning id, name
)
select id, name from ins;

create temp table _x38 on commit drop as
with ins as (
  insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                            account_id, category_id, source, planned_transaction_id)
  select now() - interval '2 minutes', pl.amount_minor, pl.amount_minor, 'debit',
         pl.account_id, pl.category_id, 'app', pl.id
  from planned_transactions pl
  where pl.name in ('Test pay A', 'Test pay B', 'Test pay pot', 'Test pay two', 'Test pay late')
  returning id, planned_transaction_id
)
select i.id as txn_id, t.name from ins i join _t38 t on t.id = i.planned_transaction_id;

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, planned_transaction_id)
select now() - interval '1 minute', 1000, 1000, 'debit', pl.account_id, pl.category_id, 'app', pl.id
from planned_transactions pl where pl.name = 'Test pay two';

create temp table _b38 on commit drop as select
  (select baseline_weekly_minor from goals where is_primary) as b,
  (select count(*) from goal_changes)                        as gc,
  (select remaining_days from v_goal_state)                  as rem,
  (select balance_minor from v_account_balance)              as bal,
  (select committed_remaining_minor from v_goal_projection)  as cr;

create temp table _c38a on commit drop as
  select * from delete_committed_payment((select txn_id from _x38 where name = 'Test pay A'), true);
insert into _r (line) select chk('[0038] cancelling reports what it freed',
  (select kind = 'cancelled' and freed_minor = 50000 from _c38a)::int, 1);
insert into _r (line) select chk('[0038] ...the baseline rises by the same release a removed commitment makes',
  (select baseline_weekly_minor from goals where is_primary),
  (select b + round(50000 * 7.0 / rem)::bigint from _b38));
insert into _r (line) select chk('[0038] ...with one goal_changes row saying why, from the old baseline to the new',
  (select (reason like 'Removed commitment "Test pay A"%'
           and old_baseline_weekly_minor = (select b from _b38)
           and new_baseline_weekly_minor = (select baseline_weekly_minor from goals where is_primary))::int
   from goal_changes order by effective_at desc limit 1)
  * (((select count(*) from goal_changes) - (select gc from _b38)) = 1)::int, 1);
insert into _r (line) select chk('[0038] ...the commitment is gone, not left posted with nothing linked',
  (select count(*) from planned_transactions where name = 'Test pay A'), 0);
insert into _r (line) select chk('[0038] ...and the payment is gone, so the bank gets the money back',
  (select balance_minor from v_account_balance) - (select bal from _b38), 50000);

create temp table _b38b on commit drop as select
  (select baseline_weekly_minor from goals where is_primary) as b,
  (select count(*) from goal_changes)                        as gc,
  (select committed_remaining_minor from v_goal_projection)  as cr;
create temp table _c38b on commit drop as
  select * from delete_committed_payment((select txn_id from _x38 where name = 'Test pay B'), false);
insert into _r (line) select chk('[0038] keeping it scheduled puts the row back on the pending list',
  (select (kind = 'rescheduled')::int * 10 + (select count(*)::int from planned_transactions
     where name = 'Test pay B' and not posted) from _c38b), 11);
insert into _r (line) select chk('[0038] ...with the baseline untouched and no goal_changes row',
  (select ((select baseline_weekly_minor from goals where is_primary) = (select b from _b38b)
           and (select count(*) from goal_changes) = (select gc from _b38b))::int), 1);
insert into _r (line) select chk('[0038] ...and committed again: the projection counts it',
  (select committed_remaining_minor from v_goal_projection) - (select cr from _b38b), 50000);

create temp table _b38c on commit drop as select
  (select baseline_weekly_minor from goals where is_primary) as b,
  (select count(*) from goal_changes)                        as gc;
create temp table _c38c on commit drop as
  select * from delete_committed_payment((select txn_id from _x38 where name = 'Test pay pot'), true);
insert into _r (line) select chk('[0038] deleting a pot payment un-draws and leaves the pot',
  (select (kind = 'draw')::int * 10 + (select count(*)::int from planned_transactions
     where name = 'Test pay pot') from _c38c), 11);
insert into _r (line) select chk('[0038] ...the payment is really gone and the pot is drawn down by it',
  (select count(*) from transactions
    where planned_transaction_id = (select id from _t38 where name = 'Test pay pot'))
  + (select drawn_minor from v_planned_progress where id = (select id from _t38 where name = 'Test pay pot')), 0);
insert into _r (line) select chk('[0038] ...even when asked to cancel: the baseline does not move',
  (select ((select baseline_weekly_minor from goals where is_primary) = (select b from _b38c)
           and (select count(*) from goal_changes) = (select gc from _b38c))::int), 1);

do $$
declare
  refused int := 0;
  two_txn uuid := (select t.id from transactions t
                    where t.planned_transaction_id = (select id from planned_transactions where name = 'Test pay two')
                    order by t.amount_minor desc limit 1);
  plain   uuid;
begin
  begin perform delete_committed_payment(two_txn, true); exception when others then refused := refused + 1; end;
  insert into transactions (occurred_at, amount_minor, my_share_minor, direction, account_id, category_id, source)
    select now() - interval '3 minutes', 1000, 1000, 'debit', a.id, c.id, 'app'
    from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc'
    returning id into plain;
  begin perform delete_committed_payment(plain, false); exception when others then refused := refused + 1; end;
  insert into _r (line) select chk('[0038] cancelling is refused while another payment is linked, and so is a non-scheduled entry',
    refused, 2);
  perform delete_committed_payment(two_txn, false);
  insert into _r (line) select chk('[0038] ...but a plain delete of one of two payments leaves the commitment posted and one payment',
    (select count(*) from planned_transactions where name = 'Test pay two' and posted)
    * 10 + (select count(*) from transactions
              where planned_transaction_id = (select id from planned_transactions where name = 'Test pay two')), 11);
end $$;

create temp table _b38d on commit drop as select
  (select baseline_weekly_minor from goals where is_primary) as b,
  (select remaining_days from v_goal_state)                  as rem;
create temp table _c38d on commit drop as
  select * from cancel_planned_commitment((select id from _t38 where name = 'Test orphan'), 'test');
insert into _r (line) select chk('[0038] an orphaned posted row is released: gone, baseline back up by its share',
  (select (freed_minor = 60000)::int from _c38d) * 10
  + ((select baseline_weekly_minor from goals where is_primary)
     = (select b + round(60000 * 7.0 / rem)::bigint from _b38d))::int, 11);
do $$
declare refused int := 0;
begin
  begin perform cancel_planned_commitment((select id from planned_transactions where name = 'Test pay late'));
        exception when others then refused := refused + 1; end;
  insert into _r (line) select chk('[0038] a commitment that still has a payment cannot be cancelled underneath it',
    refused, 1);
end $$;

create temp table _b38e on commit drop as select
  (select baseline_weekly_minor from goals where is_primary) as b,
  (select count(*) from goal_changes)                        as gc;
create temp table _c38e on commit drop as
  select * from delete_committed_payment((select txn_id from _x38 where name = 'Test pay late'), true);
insert into _r (line) select chk('[0038] cancelling a row past target_date frees nothing and writes no goal_changes row',
  (select (kind = 'cancelled' and freed_minor = 0
           and (select baseline_weekly_minor from goals where is_primary) = (select b from _b38e)
           and (select count(*) from goal_changes) = (select gc from _b38e))::int from _c38e), 1);

create temp table _c38f on commit drop as
  select * from change_planned_amount(
    (select id from _t38 where name = 'Test pay edit'), 1300.00,
    now() - interval '1 minute', false, false);
create temp table _b38f on commit drop as select
  (select baseline_weekly_minor from goals where is_primary) as b,
  (select remaining_days from v_goal_state)                  as rem;
create temp table _c38g on commit drop as
  select * from delete_committed_payment(
    (select id from transactions
      where planned_transaction_id = (select id from _t38 where name = 'Test pay edit')), true);
insert into _r (line) select chk('[0038] cancelling frees what the baseline held, not the edited figure',
  (select freed_minor from _c38g), 100000);
insert into _r (line) select chk('[0038] ...so the baseline rises by the original share only',
  (select baseline_weekly_minor from goals where is_primary),
  (select b + round(100000 * 7.0 / rem)::bigint from _b38f));

-- ── [0039] what the review of 0038 found ───────────────────────────────────

create temp table _t39 on commit drop as
with ins as (
  insert into planned_transactions
    (name, account_id, category_id, amount_minor, direction, expected_on, posted, splitwise_payable)
  select v.n, a.id, c.id, v.amt, 'debit', v.d, v.posted, v.sw
  from accounts a, categories c,
       (values
         ('Test keep split',   20000::bigint, (select target_date from goals where is_primary) - 4, true,  false),
         ('Test keep swno',    20000::bigint, (select target_date from goals where is_primary) - 3, true,  false),
         ('Test keep swyes',   20000::bigint, (select target_date from goals where is_primary) - 2, true,  true),
         ('Test overdue',      33300::bigint, (now() at time zone 'Asia/Kolkata')::date - 1,        false, false)
       ) v(n, amt, d, posted, sw)
  where a.name = 'Demo bank' and c.name = 'Misc'
  returning id, name
)
select id, name from ins;

create temp table _bo39 on commit drop as
  select committed_minor as c, committed_count as n
  from balance_on((now() at time zone 'Asia/Kolkata')::date + 3);

update planned_transactions set posted = true where name = 'Test overdue';
create temp table _bo39b on commit drop as
  select committed_minor as c, committed_count as n
  from balance_on((now() at time zone 'Asia/Kolkata')::date + 3);
insert into _r (line) select chk('[0039] an unposted scheduled item dated before today is counted by balance_on',
  (select c from _bo39) - (select c from _bo39b), 33300);
insert into _r (line) select chk('[0039] ...as one committed item',
  (select n from _bo39) - (select n from _bo39b), 1);
update planned_transactions set posted = false where name = 'Test overdue';

insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                          account_id, category_id, source, planned_transaction_id, affects_balance)
select now() - interval '2 minutes', v.amt, v.share, 'debit', pl.account_id, pl.category_id, 'app', pl.id, v.ab
from planned_transactions pl
join (values ('Test keep split', 40000::bigint, 20000::bigint, true),
             ('Test keep swno',  20000::bigint, 20000::bigint, false),
             ('Test keep swyes', 20000::bigint, 20000::bigint, false)) v(n, amt, share, ab)
  on v.n = pl.name;

do $$
declare
  refused int := 0;
  split_t uuid := (select t.id from transactions t join planned_transactions p on p.id = t.planned_transaction_id where p.name = 'Test keep split');
  swno_t  uuid := (select t.id from transactions t join planned_transactions p on p.id = t.planned_transaction_id where p.name = 'Test keep swno');
  swyes_t uuid := (select t.id from transactions t join planned_transactions p on p.id = t.planned_transaction_id where p.name = 'Test keep swyes');
begin
  begin perform delete_committed_payment(split_t, false); exception when others then refused := refused + 1; end;
  begin perform delete_committed_payment(swno_t,  false); exception when others then refused := refused + 1; end;
  insert into _r (line) select chk('[0039] keeping it scheduled is refused for a split payment and for Splitwise from an item that cannot say so',
    refused, 2);
  insert into _r (line) select chk('[0039] ...and a refusal deletes nothing',
    (select count(*) from transactions where id in (split_t, swno_t)), 2);
  perform delete_committed_payment(swyes_t, false);
  insert into _r (line) select chk('[0039] ...but a payment on Splitwise from an item that can say so goes back on the list',
    (select count(*) from planned_transactions where name = 'Test keep swyes' and not posted)
    * 10 + (select count(*) from transactions where id = swyes_t), 10);

  perform delete_committed_payment(split_t, true);
  insert into _r (line) select chk('[0039] ...and cancelling a split payment is allowed',
    (select count(*) from planned_transactions where name = 'Test keep split'), 0);
end $$;

-- ── [0040] deleting a row that was inside the reading moves the position ────

delete from asset_snapshots s using assets a
  where s.asset_id = a.id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
select a.id, (now() at time zone 'Asia/Kolkata')::date, 500000, 500000,
       now() - interval '1 hour'
from assets a where a.name = 'Splitwise';

create temp table _x_a as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_a);
create temp table _x_a_when as
  select created_at c, occurred_at o from transactions where id = (select id from _x_a);
create temp table _x_a0 as select expected_minor e, moves_since m from v_splitwise_position;
delete from transactions where id = (select id from _x_a);
insert into _r (line) select chk('[0040] deleting a row that was inside the reading takes its delta back out',
  (select expected_minor from v_splitwise_position), (select e from _x_a0) - 50000);
insert into _r (line) select chk('[0040] ...and the deletion is logged, stamped with the row''s own dates',
  (select count(*) from transaction_adjustments adj, _x_a_when w
    where adj.transaction_id = (select id from _x_a)
      and adj.new_delta_minor = 0 and adj.old_delta_minor = 50000
      and adj.row_counts and adj.row_created_at = w.c and adj.row_occurred_at = w.o), 1);

create temp table _x_b0 as select expected_minor e, moves_since m from v_splitwise_position;
create temp table _x_b as
  select t_ins((now() - interval '30 minutes')::text, 70000, 20000, 'Food') as id;
insert into _r (line) select chk('[0040] (setup) a row logged after the reading counts in full',
  (select expected_minor from v_splitwise_position), (select e from _x_b0) + 50000);
delete from transactions where id = (select id from _x_b);
insert into _r (line) select chk('[0040] deleting a row that was never inside the reading nets to zero',
  (select expected_minor from v_splitwise_position), (select e from _x_b0));
insert into _r (line) select chk('[0040] ...and leaves no move behind',
  (select moves_since from v_splitwise_position), (select m from _x_b0));

create temp table _x_b1_0 as select expected_minor e from v_splitwise_position;
create temp table _x_b1 as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food') as id;
insert into _r (line) select chk('[0040] (setup) a backdated row logged after the reading counts in full',
  (select expected_minor from v_splitwise_position), (select e from _x_b1_0) + 50000);
delete from transactions where id = (select id from _x_b1);
insert into _r (line) select chk('[0040] deleting a backdated row logged after the reading nets to zero',
  (select expected_minor from v_splitwise_position), (select e from _x_b1_0));

create temp table _x_b2_0 as select expected_minor e from v_splitwise_position;
create temp table _x_b2 as
  with ins as (
    insert into transactions (occurred_at, created_at, amount_minor, my_share_minor, direction,
                              source, account_id, category_id)
    select now() - interval '30 minutes', now() - interval '2 hours', 70000, 20000,
           'debit', 'manual', a.id, c.id
    from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Food'
    returning id)
  select id from ins;
insert into _r (line) select chk('[0040] (setup) a row entered before the reading is inside it even when dated after it',
  (select expected_minor from v_splitwise_position), (select e from _x_b2_0));
delete from transactions where id = (select id from _x_b2);
insert into _r (line) select chk('[0040] deleting a row entered before the reading but dated after it takes its delta back out',
  (select expected_minor from v_splitwise_position), (select e from _x_b2_0) - 50000);

create temp table _x_b3_0 as select expected_minor e from v_splitwise_position;
create temp table _x_b3 as
  with ins as (
    insert into transactions (occurred_at, created_at, amount_minor, my_share_minor, direction,
                              source, account_id, category_id)
    select now() + interval '10 days', now() - interval '2 hours', 70000, 20000,
           'debit', 'manual', a.id, c.id
    from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Food'
    returning id)
  select id from ins;
delete from transactions where id = (select id from _x_b3);
insert into _r (line) select chk('[0040] deleting a future-dated row that was inside the reading takes its delta back out',
  (select expected_minor from v_splitwise_position), (select e from _x_b3_0) - 50000);

create temp table _x_c as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_c);
create temp table _x_c0 as select expected_minor e from v_splitwise_position;
update transactions set my_share_minor = 40000 where id = (select id from _x_c);
insert into _r (line) select chk('[0040] (setup) the edit moves it by the change',
  (select expected_minor from v_splitwise_position), (select e from _x_c0) - 20000);
delete from transactions where id = (select id from _x_c);
insert into _r (line) select chk('[0040] an edited row that is then deleted takes back what the base held',
  (select expected_minor from v_splitwise_position), (select e from _x_c0) - 50000);
insert into _r (line) select chk('[0040] ...and its earlier edit survives it, stamped',
  (select count(*) from transaction_adjustments
    where transaction_id = (select id from _x_c) and row_counts), 2);

create or replace function t_ins_their(ts text, amt bigint) returns uuid
language sql as $$
  insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                            account_id, category_id, affects_balance)
  select ts::timestamptz, amt, amt, 'debit', 'manual', a.id, c.id, false
  from accounts a, categories c
  where a.name = 'Demo bank' and c.name = 'Misc'
  returning id;
$$;
create temp table _x_i as select t_ins_their((now() - interval '3 hours')::text, 41723) as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_i);
create temp table _x_i0 as select expected_minor e from v_splitwise_position;
delete from transactions where id = (select id from _x_i);
insert into _r (line) select chk('[0040] deleting a wrong 417.23 their-card row that was inside the reading raises the position by 417.23',
  (select expected_minor from v_splitwise_position), (select e from _x_i0) + 41723);

create temp table _x_r as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food',
               'debit', 'manual', (select id from recurring_rules where name = 'Rent')) as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_r);
create temp table _x_r0 as select expected_minor e from v_splitwise_position;
delete from transactions where id = (select id from _x_r);
insert into _r (line) select chk('[0040] deleting a recurring-rule row moves nothing',
  (select expected_minor from v_splitwise_position), (select e from _x_r0));

create temp table _x_r2 as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food',
               'debit', 'manual', (select id from recurring_rules where name = 'Rent')) as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_r2);
create temp table _x_r2_0 as select expected_minor e from v_splitwise_position;
update transactions set my_share_minor = 40000 where id = (select id from _x_r2);
delete from transactions where id = (select id from _x_r2);
insert into _r (line) select chk('[0040] edit then delete of a recurring-rule row moves nothing',
  (select expected_minor from v_splitwise_position), (select e from _x_r2_0));
insert into _r (line) select chk('[0040] ...logs no deletion, and the edit is stamped as not counted',
  (select count(*) from transaction_adjustments
    where transaction_id = (select id from _x_r2) and row_counts is false)
  * 10 + (select count(*) from transaction_adjustments where transaction_id = (select id from _x_r2)), 11);

create temp table _x_t as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours', is_transfer = true,
       transfer_group_id = gen_random_uuid() where id = (select id from _x_t);
create temp table _x_t0 as select expected_minor e from v_splitwise_position;
delete from transactions where id = (select id from _x_t);
insert into _r (line) select chk('[0040] deleting a transfer leg moves nothing',
  (select expected_minor from v_splitwise_position), (select e from _x_t0));

create temp table _x_z as
  select t_ins((now() - interval '3 hours')::text, 30000, 30000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_z);
create temp table _x_z0 as select expected_minor e from v_splitwise_position;
delete from transactions where id = (select id from _x_z);
insert into _r (line) select chk('[0040] deleting an ordinary expense moves nothing and logs nothing',
  (select expected_minor from v_splitwise_position) - (select e from _x_z0)
  + (select count(*) from transaction_adjustments where transaction_id = (select id from _x_z)), 0);

create temp table _x_l as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_l);
update transactions set my_share_minor = 30000 where id = (select id from _x_l);
insert into _r (line) select chk('[0040] an adjustment on a row that still exists is not stamped',
  (select count(*) from transaction_adjustments
    where transaction_id = (select id from _x_l) and row_counts is not null), 0);

create temp table _x_p as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_p);
create temp table _x_p_copy as select * from transactions where id = (select id from _x_p);
create temp table _x_p0 as select expected_minor e from v_splitwise_position;
delete from transactions where id = (select id from _x_p);
insert into _r (line) select chk('[0040] (setup) the row is deleted',
  (select expected_minor from v_splitwise_position), (select e from _x_p0) - 50000);
insert into transactions select * from _x_p_copy;
insert into _r (line) select chk('[0040] putting it back with its original id and dates restores the position',
  (select expected_minor from v_splitwise_position), (select e from _x_p0));
delete from transactions where id = (select id from _x_p);
insert into _r (line) select chk('[0040] deleting it a second time takes it out once, not twice',
  (select expected_minor from v_splitwise_position), (select e from _x_p0) - 50000);

update _x_p_copy set created_at = clock_timestamp();
insert into transactions select * from _x_p_copy;
insert into _r (line) select chk('[0040] putting it back with a fresh created_at restores the position',
  (select expected_minor from v_splitwise_position), (select e from _x_p0));
delete from transactions where id = (select id from _x_p);
insert into _r (line) select chk('[0040] ...and deleting that second life leaves the first life''s deletion in force',
  (select expected_minor from v_splitwise_position), (select e from _x_p0) - 50000);

insert into _r (line) select chk('[0040] ...and each life keeps its own stamp',
  (select count(distinct row_created_at) from transaction_adjustments
    where transaction_id = (select id from _x_p) and row_counts), 2);

create temp table _x_q as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_q);
create temp table _x_q_copy as select * from transactions where id = (select id from _x_q);
create temp table _x_q0 as select expected_minor e from v_splitwise_position;
update transactions set my_share_minor = 40000 where id = (select id from _x_q);
delete from transactions where id = (select id from _x_q);
update _x_q_copy set my_share_minor = 50000;
insert into transactions select * from _x_q_copy;
insert into _r (line) select chk('[0040] putting a row back with different values moves the position to what it holds now',
  (select expected_minor from v_splitwise_position), (select e from _x_q0) - 30000);

do $$
declare
  k  record;
  e0 bigint; e1 bigint; e2 bigint; e3 bigint; e4 bigint; e5 bigint; e6 bigint;
  rid uuid; d bigint;
begin
  for k in select * from (values
      ('shared debit',         'debit'::txn_direction,  70000::bigint,  20000::bigint, true,  false,   50000::bigint),
      ('their card',           'debit'::txn_direction,  41723::bigint,  41723::bigint, false, false,  -41723::bigint),
      ('settled up, in',       'credit'::txn_direction, 25000::bigint,  0::bigint,     true,  true,   -25000::bigint),
      ('plain credit',         'credit'::txn_direction, 18::bigint,     0::bigint,     true,  false,       0::bigint),
      ('I paid them',          'debit'::txn_direction,  96500::bigint, 0::bigint,     true,  false,  96500::bigint),
      ('cash credit, settles', 'credit'::txn_direction, 25000::bigint,  0::bigint,     false, true,   -25000::bigint),
      ('cash credit, plain',   'credit'::txn_direction, 18::bigint,     0::bigint,     false, false,     -18::bigint)
    ) v(label, dir, amt, share, ab, settles, want)
  loop

    select expected_minor into e0 from v_splitwise_position;
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction, source,
                              account_id, category_id, affects_balance, settles_split)
    select now() - interval '30 minutes', k.amt, k.share, k.dir, 'manual', a.id, c.id, k.ab, k.settles
    from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc'
    returning id into rid;
    select expected_minor into e1 from v_splitwise_position;
    delete from transactions where id = rid;
    d := e1 - e0;

    insert into _r (line) values (
      chk('[0040] ' || k.label || ': logged after the reading it moves the position by ' || k.want, d, k.want));

    insert into transactions (occurred_at, created_at, amount_minor, my_share_minor, direction,
                              source, account_id, category_id, affects_balance, settles_split)
    select now() - interval '3 hours', now() - interval '2 hours', k.amt, k.share, k.dir,
           'manual', a.id, c.id, k.ab, k.settles
    from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc'
    returning id into rid;
    select expected_minor into e2 from v_splitwise_position;
    delete from transactions where id = rid;
    select expected_minor into e3 from v_splitwise_position;
    insert into _r (line) values (
      chk('[0040] ' || k.label || ': deleting it undoes exactly what logging it did', e3 - e2, -d));

    insert into transactions (occurred_at, created_at, amount_minor, my_share_minor, direction,
                              source, account_id, category_id, affects_balance, settles_split)
    select now() - interval '3 hours', now() - interval '2 hours', k.amt, k.amt, 'debit',
           'manual', a.id, c.id, true, false
    from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc'
    returning id into rid;
    select expected_minor into e2 from v_splitwise_position;
    update transactions set direction = k.dir, my_share_minor = k.share,
           affects_balance = k.ab, settles_split = k.settles where id = rid;
    select expected_minor into e3 from v_splitwise_position;
    update transactions set direction = 'debit', my_share_minor = k.amt,
           affects_balance = true, settles_split = false where id = rid;
    select expected_minor into e4 from v_splitwise_position;
    update transactions set direction = k.dir, my_share_minor = k.share,
           affects_balance = k.ab, settles_split = k.settles where id = rid;
    select expected_minor into e5 from v_splitwise_position;
    delete from transactions where id = rid;
    select expected_minor into e6 from v_splitwise_position;
    insert into _r (line) values (
      chk('[0040] ' || k.label || ': editing into the kind moves it by what logging it did', e3 - e2, d));
    insert into _r (line) values (
      chk('[0040] ' || k.label || ': editing back out undoes it', e4 - e3, -d));
    insert into _r (line) values (
      chk('[0040] ' || k.label || ': an edited row that is deleted takes back what the base held', e6 - e2, 0));
  end loop;
end $$;

create temp table _x_n as
  select t_ins((now() - interval '3 hours')::text, 70000, 20000, 'Food') as id;
update transactions set created_at = now() - interval '2 hours'
  where id = (select id from _x_n);
update transactions set my_share_minor = 40000 where id = (select id from _x_n);

create temp table _x_ids as
  select id from _x_a union all select id from _x_b union all select id from _x_c
  union all select id from _x_i union all select id from _x_r union all select id from _x_p;
delete from asset_snapshots s using assets a
  where s.asset_id = a.id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
select a.id, (now() at time zone 'Asia/Kolkata')::date, 700000, 700000, clock_timestamp()
from assets a where a.name = 'Splitwise';
create temp table _x_d0 as select expected_minor e from v_splitwise_position;
delete from transaction_adjustments
  where transaction_id in (select id from _x_ids) and row_counts is not null;
insert into _r (line) select chk('[0040] a row deleted before the reading was taken is already outside it',
  (select expected_minor from v_splitwise_position), (select e from _x_d0));

create temp table _x_n0 as select expected_minor e from v_splitwise_position;
delete from transactions where id = (select id from _x_n);
insert into _r (line) select chk('[0040] a row edited before a reading and deleted after it takes back its current value',
  (select expected_minor from v_splitwise_position), (select e from _x_n0) - 30000);

-- ── [0041] a row dated in the future is counted once, not at every reading ───

delete from asset_snapshots s using assets a
  where s.asset_id = a.id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
select a.id, (now() at time zone 'Asia/Kolkata')::date, 500000, 500000,
       now() - interval '1 hour'
from assets a where a.name = 'Splitwise';

create temp table _f0 as select expected_minor e from v_splitwise_position;

create temp table _f as
  select t_ins_their((now() + interval '20 days')::text, 174000) as id;
insert into _r (line) select chk('[0041] a future-dated row logged after the reading counts once',
  (select expected_minor from v_splitwise_position), (select e from _f0) - 174000);

insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
select a.id, (now() at time zone 'Asia/Kolkata')::date, p.expected_minor, p.expected_minor, clock_timestamp()
from assets a, v_splitwise_position p where a.name = 'Splitwise'
on conflict (asset_id, as_of) do update
  set value_minor = excluded.value_minor, derived_minor = excluded.derived_minor,
      taken_at = excluded.taken_at;
insert into _r (line) select chk('[0041] the first reading does not count it again',
  (select expected_minor from v_splitwise_position), (select e from _f0) - 174000);
insert into asset_snapshots (asset_id, as_of, value_minor, derived_minor, taken_at)
select a.id, (now() at time zone 'Asia/Kolkata')::date, p.expected_minor, p.expected_minor, clock_timestamp()
from assets a, v_splitwise_position p where a.name = 'Splitwise'
on conflict (asset_id, as_of) do update
  set value_minor = excluded.value_minor, derived_minor = excluded.derived_minor,
      taken_at = excluded.taken_at;
insert into _r (line) select chk('[0041] nor does the second',
  (select expected_minor from v_splitwise_position), (select e from _f0) - 174000);
insert into _r (line) select chk('[0041] and a reading that agrees leaves nothing unexplained',
  (select unexplained_minor from v_splitwise_position), 0);

delete from transactions where id = (select id from _f);
insert into _r (line) select chk('[0041] deleting it afterwards restores the position exactly',
  (select expected_minor from v_splitwise_position), (select e from _f0));

create temp table _f2 as select t_ins_their((now() + interval '20 days')::text, 100000) as id;

create temp table _f2_0 as select expected_minor e from v_splitwise_position;
insert into _r (line) select chk('[0041] (setup) a future-dated row entered before the reading is inside it',
  (select expected_minor from v_splitwise_position), (select e from _f2_0));
update transactions set amount_minor = 150000, my_share_minor = 150000 where id = (select id from _f2);
insert into _r (line) select chk('[0041] editing it moves the position by the change',
  (select expected_minor from v_splitwise_position), (select e from _f2_0) - 50000);
delete from transactions where id = (select id from _f2);
insert into _r (line) select chk('[0041] deleting it takes back what the base held',
  (select expected_minor from v_splitwise_position), (select e from _f2_0) + 100000);

delete from asset_snapshots s using assets a
  where s.asset_id = a.id and a.name = 'Splitwise';
insert into asset_snapshots (asset_id, as_of, value_minor, taken_at)
select a.id, (now() at time zone 'Asia/Kolkata')::date, 500000, now() - interval '1 hour'
from assets a where a.name = 'Splitwise';
create temp table _g0 as select expected_minor e from v_splitwise_position;
create temp table _g as
  with ins as (
    insert into transactions (occurred_at, created_at, amount_minor, my_share_minor, direction,
                              source, account_id, category_id, affects_balance)
    select now() + interval '10 days', now() - interval '2 hours', 40000, 40000,
           'debit', 'manual', a.id, c.id, false
    from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc'
    returning id)
  select id from ins;
insert into _r (line) select chk('[0041] legacy reading: a row entered before it but dated after it still counts',
  (select expected_minor from v_splitwise_position), (select e from _g0) - 40000);
delete from transactions where id = (select id from _g);
insert into _r (line) select chk('[0041] legacy reading: deleting it nets to zero',
  (select expected_minor from v_splitwise_position), (select e from _g0));

create temp table _g2 as
  with ins as (
    insert into transactions (occurred_at, created_at, amount_minor, my_share_minor, direction,
                              source, account_id, category_id, affects_balance)
    select now() - interval '3 hours', now() - interval '2 hours', 40000, 40000,
           'debit', 'manual', a.id, c.id, false
    from accounts a, categories c where a.name = 'Demo bank' and c.name = 'Misc'
    returning id)
  select id from ins;
insert into _r (line) select chk('[0041] legacy reading: a row dated and entered before it is inside it',
  (select expected_minor from v_splitwise_position), (select e from _g0));
delete from transactions where id = (select id from _g2);
insert into _r (line) select chk('[0041] legacy reading: deleting it takes its delta back out',
  (select expected_minor from v_splitwise_position), (select e from _g0) + 40000);

-- ── [0042] a reading is stamped by the database's clock ──────────────────────

delete from asset_snapshots s using assets a
  where s.asset_id = a.id and a.name = 'Splitwise';

create temp table _s1 as select save_splitwise_reading('5137.29') as d;
insert into _r (line) select chk('[0042] a first reading is saved',
  (select count(*) from asset_snapshots s join assets a on a.id = s.asset_id
    where a.name = 'Splitwise' and s.value_minor = 513729 and s.derived_minor = 513729), 1);
insert into _r (line) select chk('[0042] it is dated in IST by the database',
  (select count(*) from _s1 where d = (clock_timestamp() at time zone 'Asia/Kolkata')::date), 1);
insert into _r (line) select chk('[0042] and stamped with the database clock, not the caller''s',
  (select count(*) from asset_snapshots s join assets a on a.id = s.asset_id
    where a.name = 'Splitwise'
      and abs(extract(epoch from clock_timestamp() - s.taken_at)) < 5), 1);

create temp table _s2_t as
  select taken_at t from asset_snapshots s join assets a on a.id = s.asset_id where a.name = 'Splitwise';
create temp table _s2_row as
  select t_ins_their(clock_timestamp()::text, 41723) as id;
update transactions set created_at = clock_timestamp() where id = (select id from _s2_row);
create temp table _s2_e as select expected_minor e from v_splitwise_position;
select save_splitwise_reading('3000');
insert into _r (line) select chk('[0042] a row logged since the last reading is derived into the new one',
  (select s.derived_minor from asset_snapshots s join assets a on a.id = s.asset_id where a.name = 'Splitwise'),
  (select e from _s2_e));
insert into _r (line) select chk('[0042] a second reading the same day replaces the first',
  (select count(*) from asset_snapshots s join assets a on a.id = s.asset_id where a.name = 'Splitwise'), 1);
insert into _r (line) select chk('[0042] ...and gets a later stamp',
  (select count(*) from asset_snapshots s join assets a on a.id = s.asset_id
    where a.name = 'Splitwise' and s.taken_at > (select t from _s2_t)), 1);
insert into _r (line) select chk('[0042] the new reading carries nothing logged since it',
  (select since_minor from v_splitwise_position), 0);
insert into _r (line) select chk('[0042] and records what it disagreed with Droplet by',
  (select unexplained_minor from v_splitwise_position), (select e from _s2_e) - 300000);

do $$
declare
  c record; got bigint;
begin
  for c in select * from (values
      ('-1250.5', -125050::bigint), ('  42 ', 4200::bigint), ('.5', 50::bigint),
      ('5.', 500::bigint), ('+7', 700::bigint), ('0', 0::bigint),
      ('4.85', 485::bigint), ('999999999.99', 99999999999::bigint)
    ) v(typed, want)
  loop
    perform save_splitwise_reading(c.typed);
    select s.value_minor into got from asset_snapshots s join assets a on a.id = s.asset_id
      where a.name = 'Splitwise';
    insert into _r (line) values (chk('[0042] ' || quote_literal(c.typed) || ' is saved as ' || c.want, got, c.want));
  end loop;
end $$;

do $$
declare
  bad text; refused int := 0; before bigint; after bigint;
begin
  select s.value_minor into before from asset_snapshots s join assets a on a.id = s.asset_id
    where a.name = 'Splitwise';
  foreach bad in array array['12.345', 'abc', '', '   ', '1e3', '1,000', '--5', '5-', '1234567890',
                             '12.3.4', '.', '-', '5 5'] loop
    begin
      perform save_splitwise_reading(bad);
    exception when others then
      refused := refused + 1;
    end;
  end loop;
  begin perform save_splitwise_reading(null); exception when others then refused := refused + 1; end;
  select s.value_minor into after from asset_snapshots s join assets a on a.id = s.asset_id
    where a.name = 'Splitwise';
  insert into _r (line) values (chk('[0042] a third decimal, text, an empty field, an exponent and the rest are all refused',
    refused, 14));
  insert into _r (line) values (chk('[0042] ...and a refusal changes nothing', after - before, 0));
end $$;

set local role authenticated;
select save_splitwise_reading('1.00');
reset role;
insert into _r (line) select chk('[0042] it works under the app''s role',
  (select s.value_minor from asset_snapshots s join assets a on a.id = s.asset_id where a.name = 'Splitwise'), 100);

-- ── [0043] a savings account, and a weekly forecast that needs no goal ──────────
--
-- Runs last, on a ledger every other block has already written to, so every figure is
-- a delta from a baseline read on the spot, or is rebuilt here from the view's own
-- inputs by a different route. The Savings account is the one 0043 inserts.
--
-- Since 0043 there are two accounts, so every earlier read of "the" balance in this
-- file names Demo bank: `(select balance_minor from v_account_balance)` and
-- `(select id from accounts limit 1)` would otherwise error on a second row, or pick
-- whichever account came first.

create temp table _w43 as
  select date_trunc('week', now() at time zone 'Asia/Kolkata')::date   as cw,
         (now() at time zone 'Asia/Kolkata')::date                      as today;

-- The forecast rebuilt by exponential smoothing over complete weeks, oldest first:
-- S = spend + d·S, W = 1 + d·W, forecast = S / W. The same figure as
-- Σ d^age · spend / Σ d^age, reached without ages, window functions or power().
create function pg_temp._fc43() returns bigint language plpgsql as $$
declare r record; d numeric; s numeric := 0; w numeric := 0; n int := 0;
begin
  select decay into d from forecast_settings;
  for r in select spend_minor from v_spend_week where is_complete order by week_start loop
    s := r.spend_minor + d * s;  w := 1 + d * w;  n := n + 1;
  end loop;
  if n = 0 then return (select carry_minor from forecast_settings); end if;
  return round(s / w);
end $$;

insert into _r (line) select chk('[0043] the usual week is the decay-weighted mean of complete weeks',
  (select weekly_minor from v_spend_forecast), pg_temp._fc43());
insert into _r (line) select chk('[0043] ...using every complete week since starts_on',
  (select weeks_used from v_spend_forecast),
  (select (cw - (select starts_on from forecast_settings)) / 7 from _w43));
insert into _r (line) select chk('[0043] the current week is in v_spend_week and is not complete',
  (select count(*) from v_spend_week w, _w43 where w.week_start = _w43.cw and not w.is_complete), 1);
insert into _r (line) select chk('[0043] ...and no other week is incomplete',
  (select count(*) from v_spend_week where not is_complete), 1);
insert into _r (line) select chk('[0043] spent this week is the current week''s row',
  (select spent_this_week_minor from v_spend_forecast),
  (select spend_minor from v_spend_week w, _w43 where w.week_start = _w43.cw));
insert into _r (line) select chk('[0043] left this week is the usual week less spent',
  (select left_this_week_minor from v_spend_forecast),
  (select weekly_minor - spent_this_week_minor from v_spend_forecast));
insert into _r (line) select chk('[0043] days left in the week count today',
  (select days_left_in_week from v_spend_forecast),
  (select 8 - extract(isodow from today) from _w43));

-- A decay of 1 is a plain mean: the weighting reduces to what it should.
update forecast_settings set decay = 1;
insert into _r (line) select chk('[0043] at decay 1 the usual week is the plain mean',
  (select weekly_minor from v_spend_forecast),
  (select round(avg(spend_minor)) from v_spend_week where is_complete));
update forecast_settings set decay = 0.70;

-- Zero-spend weeks are weeks. Counting from June, before the ledger opened, every Monday
-- is a row, and the column sums to what the feed says directly.
update forecast_settings set starts_on = '2026-06-01';
insert into _r (line) select chk('[0043] every Monday from starts_on is a row, quiet weeks included',
  (select count(*) from v_spend_week), (select (cw - date '2026-06-01') / 7 + 1 from _w43));
insert into _r (line) select chk('[0043] ...and the weeks sum to the feed''s own total over the same span',
  (select sum(spend_minor) from v_spend_week),
  (select coalesce(sum(case when direction = 'debit' then my_share_minor else -my_share_minor end), 0)
     from v_txn_feed, _w43
    where counts_spend
      and (occurred_at at time zone 'Asia/Kolkata')::date between date '2026-06-01' and cw + 6));
update forecast_settings set starts_on = '2026-08-31';

-- What counts toward a week is counts_spend's answer and nothing else, bucketed in IST.
create temp table _sw0 as select week_start, spend_minor from v_spend_week;
create temp table _pl43 as
with ins as (
  insert into planned_transactions
    (name, account_id, category_id, amount_minor, direction, expected_on, posted)
  select 'Test 0043 one-off', a.id, c.id, 500000, 'debit', (select cw - 5 from _w43), true
  from accounts a, categories c
  where a.name = 'Demo bank' and c.name = 'Shopping'
  returning id
)
select id from ins;
-- 02:00 IST on the Monday of the last complete week is 20:30 UTC on the Sunday before.
create temp table _d43 as select t_ins(
  ((((select cw from _w43) - 7) + time '02:00') at time zone 'Asia/Kolkata')::text,
  43000, 43000, 'Food') as id;
select t_ins(((((select cw from _w43) - 6) + time '13:00') at time zone 'Asia/Kolkata')::text,
  94800, 47400, 'Food');                                              -- shared: the share counts
select t_ins(((((select cw from _w43) - 6) + time '14:00') at time zone 'Asia/Kolkata')::text,
  10000, 10000, 'Food', 'credit', 'manual', null, null,
  (select id from _d43));                                             -- its refund nets
select t_ins(((((select cw from _w43) - 5) + time '09:00') at time zone 'Asia/Kolkata')::text,
  160000, 160000, 'Rent', 'debit', 'autopost',
  (select id from recurring_rules order by name limit 1));            -- an auto-pay
select t_ins(((((select cw from _w43) - 5) + time '10:00') at time zone 'Asia/Kolkata')::text,
  500000, 500000, 'Shopping', 'debit', 'app', null, (select id from _pl43)); -- a one-off
select t_ins(((((select cw from _w43) - 5) + time '11:00') at time zone 'Asia/Kolkata')::text,
  30000, 0, 'Misc', 'credit');                                        -- a settlement
select t_ins(((((select cw from _w43) + 7) + time '11:00') at time zone 'Asia/Kolkata')::text,
  70000, 70000, 'Food');                                              -- next week

insert into _r (line) select chk('[0043] a Monday-02:00-IST row, a share and a refund move their own week by 434.00',
  (select w.spend_minor - b.spend_minor from v_spend_week w join _sw0 b using (week_start), _w43
    where w.week_start = _w43.cw - 7), 43000 + 47400 - 10000);
insert into _r (line) select chk('[0043] ...the week before it does not move (UTC would have put the 02:00 row there)',
  (select w.spend_minor - b.spend_minor from v_spend_week w join _sw0 b using (week_start), _w43
    where w.week_start = _w43.cw - 14), 0);
insert into _r (line) select chk('[0043] auto-pays, one-offs, settlements and next week''s row move no week',
  (select sum(w.spend_minor - b.spend_minor) from v_spend_week w join _sw0 b using (week_start)),
  43000 + 47400 - 10000);
insert into _r (line) select chk('[0043] a week in the future is not a row',
  (select count(*) from v_spend_week w, _w43 where w.week_start > _w43.cw), 0);
insert into _r (line) select chk('[0043] the forecast still equals its rebuild after the ledger moved',
  (select weekly_minor from v_spend_forecast), pg_temp._fc43());

-- ── a transfer moves money between accounts and touches nothing else ──
create temp table _x43 as select
  (select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
    where a.role = 'spending')                               as sbi,
  (select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
    where a.role = 'savings')                                as sav,
  (select net_worth_minor from v_net_worth)                  as nw,
  (select spent_this_week_minor from v_spend_forecast)       as spent,
  (select weekly_minor from v_spend_forecast)                as weekly,
  (select sum(spend_minor) from v_spend_week)                as weeks,
  (select expected_minor from v_splitwise_position)          as sw,
  (select count(*) from transaction_adjustments)             as adj,
  (select bank_now_minor from balance_on((now() at time zone 'Asia/Kolkata')::date + 10)) as bo;

create temp table _g43 as select transfer_to_savings('10000.50') as g;

insert into _r (line) select chk('[0043] a transfer lowers the bank by the amount',
  (select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
    where a.role = 'spending') - (select sbi from _x43), -1000050);
insert into _r (line) select chk('[0043] ...and raises Savings by the same amount',
  (select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
    where a.role = 'savings') - (select sav from _x43), 1000050);
insert into _r (line) select chk('[0043] ...net worth does not move',
  (select net_worth_minor from v_net_worth) - (select nw from _x43), 0);
insert into _r (line) select chk('[0043] ...spent this week does not move',
  (select spent_this_week_minor from v_spend_forecast) - (select spent from _x43), 0);
insert into _r (line) select chk('[0043] ...no week moves, nor the usual week',
  (select sum(spend_minor) from v_spend_week) - (select weeks from _x43)
  + (select weekly_minor from v_spend_forecast) - (select weekly from _x43), 0);
insert into _r (line) select chk('[0043] ...the Splitwise position does not move, and nothing is logged against it',
  (select expected_minor from v_splitwise_position) - (select sw from _x43)
  + (select count(*) from transaction_adjustments) - (select adj from _x43), 0);
insert into _r (line) select chk('[0043] ...balance_on''s bank falls with the bank',
  (select bank_now_minor from balance_on((now() at time zone 'Asia/Kolkata')::date + 10))
  - (select bo from _x43), -1000050);
insert into _r (line) select chk('[0043] it is two legs sharing one transfer_group_id: a debit on the bank, a credit on Savings',
  (select count(*) from transactions t join accounts a on a.id = t.account_id
    where t.transfer_group_id = (select g from _g43) and t.is_transfer and t.source = 'transfer'
      and t.my_share_minor = 0 and t.amount_minor = 1000050
      and ((t.direction = 'debit' and a.role = 'spending') or (t.direction = 'credit' and a.role = 'savings'))), 2);
insert into _r (line) select chk('[0043] ...neither leg counts as spend',
  (select count(*) from v_txn_feed f join transactions t using (id)
    where t.transfer_group_id = (select g from _g43) and f.counts_spend), 0);

-- Every shape the typed figure may take, converted exactly; every other one refused.
do $$
declare c record;
begin
  for c in select * from (values
      ('4.85', 485::bigint), ('  42 ', 4200::bigint), ('.5', 50::bigint), ('5.', 500::bigint),
      ('+7', 700::bigint), ('0.01', 1::bigint), ('999999999.99', 99999999999::bigint)
    ) v(typed, want)
  loop
    insert into _r (line) values (chk('[0043] ' || quote_literal(c.typed) || ' is ' || c.want || ' paise',
      typed_rupees_to_paise(c.typed), c.want));
  end loop;
end $$;

do $$
declare bad text; refused int := 0; before bigint; after bigint; anchor timestamptz;
begin
  select count(*) into before from transactions;
  foreach bad in array array['12.345', '0', '0.00', '-5', '-0.01', '', '   ', 'abc', '1e3',
                             '1,000', '1234567890', '.', '.123'] loop
    begin perform transfer_to_savings(bad); exception when others then refused := refused + 1; end;
  end loop;
  begin perform transfer_to_savings(null); exception when others then refused := refused + 1; end;
  select opening_balance_as_of into anchor from accounts where role = 'savings';
  begin perform transfer_to_savings('100', anchor); exception when others then refused := refused + 1; end;
  begin perform transfer_to_savings('100', now() + interval '25 hours'); exception when others then refused := refused + 1; end;
  begin perform transfer_to_savings('100', null); exception when others then refused := refused + 1; end;
  begin perform savings_money_in('0'); exception when others then refused := refused + 1; end;
  begin perform savings_money_in('1.234'); exception when others then refused := refused + 1; end;
  begin perform savings_money_in('100', anchor); exception when others then refused := refused + 1; end;
  select count(*) into after from transactions;
  insert into _r (line) values (chk('[0043] a third decimal, zero, a sign, empty, text, a date inside the opening balance and the rest are refused',
    refused, 20));
  insert into _r (line) values (chk('[0043] ...and a refusal writes nothing', after - before, 0));
end $$;

-- ── money in to Savings is income to it and nothing else ──
create temp table _m43b as select
  (select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
    where a.role = 'spending')                               as sbi,
  (select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
    where a.role = 'savings')                                as sav,
  (select net_worth_minor from v_net_worth)                  as nw,
  (select spent_this_week_minor from v_spend_forecast)       as spent,
  (select expected_minor from v_splitwise_position)          as sw;
create temp table _m43 as select savings_money_in('250', now(), 'Interest') as id;
create temp table _m43n as select savings_money_in('1') as id;

insert into _r (line) select chk('[0043] money in raises Savings',
  (select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
    where a.role = 'savings') - (select sav from _m43b), 25100);
insert into _r (line) select chk('[0043] ...and net worth by the same',
  (select net_worth_minor from v_net_worth) - (select nw from _m43b), 25100);
insert into _r (line) select chk('[0043] ...the bank, this week''s spend and the Splitwise position do not move',
  abs((select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
        where a.role = 'spending') - (select sbi from _m43b))
  + abs((select spent_this_week_minor from v_spend_forecast) - (select spent from _m43b))
  + abs((select expected_minor from v_splitwise_position) - (select sw from _m43b)), 0);
insert into _r (line) select chk('[0043] ...it never counts as spend, and carries its note or ''Money in''',
  (select count(*) from v_txn_feed f where not f.counts_spend and not f.is_transfer
     and f.my_share_minor = 0 and f.direction = 'credit' and f.source = 'savings'
     and ((f.id = (select id from _m43) and f.note = 'Interest')
       or (f.id = (select id from _m43n) and f.note = 'Money in'))), 2);

-- ── balance_on answers once, for the spending account, at the usual week's rate ──
insert into _r (line) select chk('[0043] balance_on returns one row with two accounts',
  (select count(*) from balance_on((now() at time zone 'Asia/Kolkata')::date + 10)), 1);
insert into _r (line) select chk('[0043] ...its bank is the spending account alone',
  (select bank_now_minor from balance_on((now() at time zone 'Asia/Kolkata')::date + 10)),
  (select balance_minor from v_account_balance b join accounts a on a.id = b.account_id
    where a.role = 'spending'));
insert into _r (line) select chk('[0043] ...its daily rate is the usual week / 7, rounded',
  (select avg_daily_minor from balance_on((now() at time zone 'Asia/Kolkata')::date + 10)),
  (select round(weekly_minor / 7.0) from v_spend_forecast));
insert into _r (line) select chk('[0043] ...and spending is that rate for each day ahead',
  (select discretionary_minor - avg_daily_minor * 10
     from balance_on((now() at time zone 'Asia/Kolkata')::date + 10)), 0);

-- ── Start fresh: the carry stands until one full week has completed ──
update forecast_settings
   set starts_on = (select cw from _w43), carry_minor = 123456;
insert into _r (line) select chk('[0043] reset this Monday: the usual week is the carry',
  (select weekly_minor from v_spend_forecast), 123456);
insert into _r (line) select chk('[0043] ...from no complete weeks, flagged as the carry',
  (select weeks_used + case when uses_carry then 10 else 0 end from v_spend_forecast), 10);
insert into _r (line) select chk('[0043] ...and this week''s spend is still counted against it',
  (select spent_this_week_minor from v_spend_forecast),
  (select spend_minor from v_spend_week w, _w43 where w.week_start = _w43.cw));
insert into _r (line) select chk('[0043] ...balance_on runs at the carry''s rate',
  (select avg_daily_minor from balance_on((now() at time zone 'Asia/Kolkata')::date + 3)),
  round(123456 / 7.0));
update forecast_settings set starts_on = (select cw - 7 from _w43);
insert into _r (line) select chk('[0043] a week later: one complete week, and it replaces the carry',
  (select weekly_minor from v_spend_forecast),
  (select spend_minor from v_spend_week w, _w43 where w.week_start = _w43.cw - 7));
insert into _r (line) select chk('[0043] ...no longer flagged as the carry',
  (select weeks_used + case when uses_carry then 10 else 0 end from v_spend_forecast), 1);
update forecast_settings set starts_on = (select cw from _w43), carry_minor = null;
insert into _r (line) select chk('[0043] with no weeks and no carry there is no figure',
  (select count(*) from v_spend_forecast where weekly_minor is null and left_this_week_minor is null), 1);

-- The table is one row, and starts_on is a Monday.
do $$
declare refused int := 0;
begin
  begin insert into forecast_settings (id, starts_on) values (false, '2026-08-31');
  exception when others then refused := refused + 1; end;
  begin insert into forecast_settings (starts_on) values ('2026-08-31');
  exception when others then refused := refused + 1; end;
  begin update forecast_settings set starts_on = '2026-09-01';
  exception when others then refused := refused + 1; end;
  begin update forecast_settings set decay = 0;
  exception when others then refused := refused + 1; end;
  insert into _r (line) values (chk('[0043] a second row, a Tuesday and a decay of 0 are refused', refused, 4));
end $$;
update forecast_settings set starts_on = '2026-08-31', carry_minor = null, decay = 0.70;

-- ── start_fresh_forecast(): the Start fresh button, in one call ──
create temp table _sf43 as select weekly_minor as weekly from v_spend_forecast;
create temp table _sf43r as select start_fresh_forecast() as carried;
insert into _r (line) select chk('[0043] start fresh returns the usual week as it stood',
  (select carried from _sf43r), (select weekly from _sf43));
insert into _r (line) select chk('[0043] ...counts from this IST Monday',
  (select (starts_on = cw)::int from forecast_settings, _w43), 1);
insert into _r (line) select chk('[0043] ...and carries that figure',
  (select carry_minor from forecast_settings), (select weekly from _sf43));
insert into _r (line) select chk('[0043] ...after which the forecast reads the carry',
  (select weekly_minor from v_spend_forecast), (select weekly from _sf43));
insert into _r (line) select chk('[0043] ...from no complete weeks, with uses_carry true',
  (select weeks_used + case when uses_carry then 10 else 0 end from v_spend_forecast), 10);
insert into _r (line) select chk('[0043] pressing it again the same week carries the same figure',
  (select start_fresh_forecast()), (select weekly from _sf43));
-- No complete week since this Monday and no carry: nothing to carry, so it refuses and
-- leaves the row alone.
update forecast_settings set carry_minor = null;
do $$
declare refused int := 0;
begin
  begin perform start_fresh_forecast();
  exception when others then
    if sqlerrm like 'There is no usual week to carry%' then refused := 1; end if;
  end;
  insert into _r (line) values (chk('[0043] with nothing to carry it is refused, and nothing changes',
    refused + (select count(*) from forecast_settings
                where carry_minor is null and starts_on = (select cw from _w43)), 2));
end $$;
update forecast_settings set starts_on = '2026-08-31', carry_minor = null, decay = 0.70;

-- ── v_account_balance carries the role, last ──
insert into _r (line) select chk('[0043] v_account_balance has exactly one row per role: one spending, one savings',
  (select count(*) * 100 + count(*) filter (where role = 'spending') * 10
          + count(*) filter (where role = 'savings') from v_account_balance), 211);
insert into _r (line) select chk('[0043] ...each row''s role is its account''s',
  (select count(*) from v_account_balance b join accounts a on a.id = b.account_id
    where b.role = a.role), (select count(*) from accounts));
insert into _r (line) select chk('[0043] ...appended last, the four columns before it where they were',
  (select (string_agg(attname, ',' order by attnum) = 'account_id,name,type,balance_minor,role')::int
     from pg_attribute where attrelid = 'v_account_balance'::regclass and attnum > 0
      and not attisdropped), 1);
insert into _r (line) select chk('[0043] ...and it still runs as invoker [FIX-4]',
  (select count(*) from pg_class where relname = 'v_account_balance'
     and array_to_string(reloptions, ',') like '%security_invoker=true%'), 1);

-- Security: the views run as the caller [FIX-4], the table is behind RLS, the functions
-- are the signed-in app's and the service's, and the anonymous key sees nothing.
insert into _r (line) select chk('[0043] both views run as invoker',
  (select count(*) from pg_class where relname in ('v_spend_week', 'v_spend_forecast')
     and array_to_string(reloptions, ',') like '%security_invoker=true%'), 2);
insert into _r (line) select chk('[0043] forecast_settings has RLS and exactly one policy',
  (select count(*) from pg_class c where c.relname = 'forecast_settings' and c.relrowsecurity
     and (select count(*) from pg_policy p where p.polrelid = c.oid) = 1), 1);
insert into _r (line) select chk('[0043] anon may call none of the four functions; the app and the service may call all',
  (select count(*) from (values ('transfer_to_savings(text,timestamptz)'),
                                ('savings_money_in(text,timestamptz,text)'),
                                ('typed_rupees_to_paise(text)'),
                                ('start_fresh_forecast()')) f(sig)
    where not has_function_privilege('anon', f.sig, 'execute')
      and has_function_privilege('authenticated', f.sig, 'execute')
      and has_function_privilege('service_role', f.sig, 'execute')), 4);
do $$
declare n int;
begin
  set local role anon;
  begin select count(*) into n from v_spend_forecast where weekly_minor is not null;
  exception when insufficient_privilege then n := 0; end;
  reset role;
  insert into _r (line) values (chk('[0043] the anonymous key reads no forecast', n, 0));
end $$;

-- The app calls the transfer as the signed-in user, under row-level security.
create temp table _a43 as select balance_minor b from v_account_balance where name = 'Demo bank';
set local role authenticated;
select transfer_to_savings('1.00');
reset role;
insert into _r (line) select chk('[0043] a transfer works under the app''s role',
  (select balance_minor from v_account_balance where name = 'Demo bank') - (select b from _a43), -100);

-- The app calls Start fresh the same way: rpc("start_fresh_forecast") as the signed-in user.
do $$
declare want bigint; got bigint;
begin
  select weekly_minor into want from v_spend_forecast;
  set local role authenticated;
  got := start_fresh_forecast();
  reset role;
  insert into _r (line) values (chk('[0043] start fresh works under the app''s role',
    (got - want) + (select count(*) from forecast_settings
                     where starts_on = (select cw from _w43) and carry_minor = want), 1));
end $$;
update forecast_settings set starts_on = '2026-08-31', carry_minor = null, decay = 0.70;

-- ── [0045] Scheduled items repeat ─────────────────────────────────────────────────
-- A private series, so the live ones are untouched: every 10 days from yesterday.
insert into planned_series (stem, account_id, amount_minor, step_days, last_on)
select 'Regression series', id, 12300, 10, (now() at time zone 'Asia/Kolkata')::date - 1
from accounts where role = 'spending' and is_active;
create temp table _s45 as select id from planned_series where stem = 'Regression series';
select extend_planned_series();
insert into _r (line) select chk('[0045] extending writes every occurrence inside 90 days',
  (select count(*) from planned_transactions where series_id = (select id from _s45)), 9::bigint);
insert into _r (line) select chk('[0045] extending again writes nothing', extend_planned_series(), 0);
delete from planned_transactions where id = (select id from planned_transactions
  where series_id = (select id from _s45) order by expected_on desc limit 1);
insert into _r (line) select chk('[0045] a removed upcoming row is not written back',
  extend_planned_series(), 0);
update planned_transactions set amount_minor = 45600 where id = (select id from planned_transactions
  where series_id = (select id from _s45) order by expected_on desc limit 1);
insert into _r (line) select chk('[0045] the series takes the latest row''s new amount',
  (select amount_minor from planned_series where id = (select id from _s45)), 45600::bigint);
update planned_transactions set amount_minor = 99900 where id = (select id from planned_transactions
  where series_id = (select id from _s45) order by expected_on limit 1);
insert into _r (line) select chk('[0045] an earlier row''s change leaves the series alone',
  (select amount_minor from planned_series where id = (select id from _s45)), 45600::bigint);
do $$
declare sid uuid := (select id from _s45);
begin
  set local role authenticated;
  perform stop_planned_series(sid);
  reset role;
end $$;
insert into _r (line) select chk('[0045] stopping removes every upcoming row, under the app''s role',
  (select count(*) from planned_transactions where series_id = (select id from _s45)), 0::bigint);
insert into _r (line) select chk('[0045] a stopped series writes nothing more', extend_planned_series(), 0);
insert into _r (line) select chk('[0045] shared rental rows written by a series stay payable on Splitwise',
  (select count(*) from planned_transactions where name like 'Shared rental%' and not splitwise_payable), 0::bigint);

-- ── [0049] Changing a transaction's date ───────────────────────────────────────────
-- A Food debit dated yesterday 13:00 IST, moved fourteen days back: the week it left falls
-- by its share and the week it joins rises by it; the bank, the Splitwise position and the
-- time of day do not move. Deltas from figures read on the spot, like the blocks above.
-- [FIX-1]'s fixture anchored the spending account at 20:00 yesterday; put it forty days
-- back for this block, so both dates sit after it (rolled back with everything else).
update accounts set opening_balance_as_of = ist(-40, '00:00') where role = 'spending' and is_active;
create temp table _t49 as
  with ins as (
    insert into transactions (occurred_at, amount_minor, my_share_minor, direction,
                              source, account_id, category_id)
    select ist(-1, '13:00'), 32100, 32100, 'debit', 'app', a.id, c.id
    from accounts a, categories c where a.role = 'spending' and a.is_active and c.name = 'Food'
    returning id)
  select id from ins;
create temp table _w49 as select
  date_trunc('week', ist(-1, '13:00') at time zone 'Asia/Kolkata')::date as w_from,
  date_trunc('week', ist(-15, '13:00') at time zone 'Asia/Kolkata')::date as w_to;
create temp table _b49 as select
  (select spend_minor from v_spend_week where week_start = (select w_from from _w49)) as s_from,
  (select spend_minor from v_spend_week where week_start = (select w_to from _w49)) as s_to,
  (select balance_minor from v_account_balance where role = 'spending') as bal,
  (select expected_minor from v_splitwise_position) as pos;
do $$
declare tid uuid := (select id from _t49);
begin
  set local role authenticated;
  perform change_transaction_date(tid, (now() at time zone 'Asia/Kolkata')::date - 15);
  reset role;
end $$;
insert into _r (line) select chk('[0049] the week it left falls by its share',
  (select spend_minor from v_spend_week where week_start = (select w_from from _w49)) - (select s_from from _b49), -32100);
insert into _r (line) select chk('[0049] the week it joins rises by its share',
  (select spend_minor from v_spend_week where week_start = (select w_to from _w49)) - (select s_to from _b49), 32100);
insert into _r (line) select chk('[0049] the bank balance does not move',
  (select balance_minor from v_account_balance where role = 'spending') - (select bal from _b49), 0);
insert into _r (line) select chk('[0049] the Splitwise position does not move',
  (select expected_minor from v_splitwise_position) - (select pos from _b49), 0);
insert into _r (line) select chk('[0049] the time of day is kept, the day moves',
  (select count(*) from transactions where id = (select id from _t49)
     and occurred_at = ist(-15, '13:00')), 1);

-- Moved to today at a time still to come: stamped now, so the balance still counts it.
update transactions set occurred_at = ist(-3, '23:59') where id = (select id from _t49);
select change_transaction_date((select id from _t49), (now() at time zone 'Asia/Kolkata')::date);
insert into _r (line) select chk('[0049] today at a later hour is capped at now',
  (select count(*) from transactions where id = (select id from _t49) and occurred_at <= now()
     and (occurred_at at time zone 'Asia/Kolkata')::date = (now() at time zone 'Asia/Kolkata')::date), 1);

create or replace function pg_temp.refused49(p_id uuid, p_date date) returns int
language plpgsql as $$
begin
  perform change_transaction_date(p_id, p_date);
  return 0;
exception when others then
  return 1;
end $$;
insert into _r (line) select chk('[0049] a future date is refused',
  pg_temp.refused49((select id from _t49), (now() at time zone 'Asia/Kolkata')::date + 1), 1);
insert into _r (line) select chk('[0049] a date at or before the opening anchor is refused',
  pg_temp.refused49((select id from _t49),
    (select (opening_balance_as_of at time zone 'Asia/Kolkata')::date - 1
     from accounts where role = 'spending' and is_active)), 1);
select transfer_to_savings('1.00');
insert into _r (line) select chk('[0049] a transfer leg is refused',
  pg_temp.refused49((select id from transactions where is_transfer order by created_at desc limit 1),
    (now() at time zone 'Asia/Kolkata')::date - 1), 1);
insert into _r (line) select chk('[0049] a row a recurring rule posted is refused',
  pg_temp.refused49((select id from transactions where recurring_rule_id is not null
                     order by occurred_at desc limit 1),
    (now() at time zone 'Asia/Kolkata')::date - 1), 1);

-- One result set, so every assertion is visible whichever client runs this.

select line from _r order by seq;

rollback;
