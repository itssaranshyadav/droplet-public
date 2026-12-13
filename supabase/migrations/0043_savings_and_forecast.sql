-- 0043 — a savings account, and a weekly spending forecast that needs no goal.
--
-- The savings goal comes out of the app. Its tables and views stay exactly as they
-- are -- history is kept, regression.sql keeps passing, nothing here touches them -- but
-- nothing on a screen will read them once the app that goes with this ships. Two things
-- replace what the screens used to take from the goal:
--
--   1. A SAVINGS ACCOUNT. It only ever receives fixed transfers from the main account (a round
--      sum at a time), has no spending, and rarely gets other money in. accounts.role says which
--      account is which, so nothing has to find an account by its name or by `limit 1`.
--
--   2. A WEEKLY FORECAST in place of the goal's allowance. Your usual week is a weighted
--      average of past complete weeks, each older week counting `decay` (0.70) as much as
--      the one after it. 0.70 was chosen on synthetic tests for how fast it adapts to a
--      new level of spending (90% of the way in 7 weeks, against 11 at 0.80), which is
--      what a move to a new city does to a budget.
--
-- DEPLOY ORDER: do NOT apply this on its own. Once a second account exists, the app at
-- the previous commit folds it into the Bank figure (`accounts ... limit(1)` and an
-- unfiltered v_account_balance read). It ships together with the app that reads
-- accounts.role -- database first, then the app, minutes apart.
--
-- What this does NOT change, and why each still holds:
--   * Spend is still decided once, by v_txn_feed.counts_spend. A transfer leg is
--     `is_transfer`, so it never counts [invariant 6]; a credit without refund_of never
--     counts [FIX-9]. v_spend_week is built on that column and nothing else.
--   * v_splitwise_position excludes transfers already, and splitwise_delta() of an
--     ordinary credit that does not settle a split is 0, so neither function here can
--     move the Splitwise position.
--   * v_net_worth sums every account's balance, so a transfer -- one leg out, one leg in
--     -- leaves net worth where it was. Money in to Savings raises it, as it should.
--   * Every week boundary is IST [invariant 7]; money is bigint paise [invariant 1], and
--     the rupees reach the functions as the string that was typed, converted in numeric.
--
-- Revert:
--   drop function start_fresh_forecast();
--   drop view v_spend_forecast; drop view v_spend_week; drop table forecast_settings;
--   drop function transfer_to_savings(text, timestamptz);
--   drop function savings_money_in(text, timestamptz, text);
--   drop function typed_rupees_to_paise(text);
--   delete the Savings account's transactions and row; drop index accounts_one_active_per_role;
--   and re-run 0039's balance_on (which reads v_goal_projection.avg_daily_spend_minor).
--   LEAVE accounts.role IN PLACE: v_account_balance reads it, `create or replace` cannot
--   remove a view column, and `drop column role cascade` would take v_account_balance,
--   v_reconciliation, v_net_worth and v_goal_projection with it. With Savings gone the
--   column is 'spending' on the one row left, and the old app never reads it.

-- ── 1. Which account is which ────────────────────────────────────────────────

alter table accounts
  add column role text not null default 'spending'
  check (role in ('spending', 'savings'));

-- The default already says so; written out so the record says it was decided.
-- On a fresh database there are no accounts yet; supabase/seed.sql sets the role itself.
update accounts set role = 'spending' where name = 'Demo bank';

-- One active account per role. transfer_to_savings, savings_money_in and balance_on
-- each pick "the" account of a role; two would make the pick arbitrary and balance_on
-- return two rows. Changing bank later is: deactivate the old one, add the new one.
create unique index accounts_one_active_per_role on accounts (role) where is_active;

comment on column accounts.role is
  'spending: the account discretionary and committed spend leaves from (the main bank account). '
  'savings: receives fixed transfers from it and rarely anything else; never spent from [0043].';

-- The balance view carries the role, so the app tells the main account from Savings in the one read it
-- already makes. Appended LAST: `create or replace view` may add columns only at the end,
-- and v_reconciliation, v_net_worth and v_goal_projection, which read this view, keep
-- working because the four columns they know are where they were. The body is 0012's,
-- unchanged. security_invoker is restated rather than trusted to survive the replace
-- [FIX-4]; the anon key ships in the bundle.
create or replace view v_account_balance with (security_invoker = true) as
  select a.id as account_id,
         a.name,
         a.type,
         a.opening_balance_minor::numeric + coalesce(sum(
           case when t.direction = 'credit' then t.amount_minor
                else -t.amount_minor end), 0::numeric) as balance_minor,
         a.role
  from accounts a
  left join transactions t
    on t.account_id = a.id
   and (a.opening_balance_as_of is null or t.occurred_at > a.opening_balance_as_of)
   and t.occurred_at <= now()
   and t.affects_balance
  group by a.id, a.name, a.type, a.opening_balance_minor, a.role;

-- ── 2. The Savings account ───────────────────────────────────────────────────
--
-- Its opening balance is its real balance at opening_balance_as_of. Every transfer made
-- before that instant is inside the figure; one made after it must be logged with
-- transfer_to_savings, which refuses anything dated at or before the anchor so the same
-- money cannot be counted twice.
--
-- Opened empty: nothing has been moved into it yet, so every rupee it ever holds arrives through transfer_to_savings or
-- savings_money_in, and none is inside an opening balance. Anchored at the start of the
-- IST day it is applied, not at now(): transfer_to_savings refuses anything at or before
-- the anchor, and now() is the transaction's own start, so a transfer in the same
-- transaction -- the regression suite's -- would be refused. No transfer happened earlier
-- that day. No bank was named, so the card says "Savings"; renaming it is one update.
insert into accounts (name, type, role, opening_balance_minor, opening_balance_as_of)
values ('Savings', 'bank', 'savings', 0,
        date_trunc('day', now() at time zone 'Asia/Kolkata') at time zone 'Asia/Kolkata');

-- ── 3. Rupees as typed ───────────────────────────────────────────────────────
--
-- The same parse save_splitwise_reading does [0042], for an amount that must be
-- positive: digits, at most two decimals, a third decimal refused rather than rounded
-- away, and converted in numeric, which is exact [invariant 1]. A sign is refused
-- outright -- a transfer has a direction already, and "-500" is a typo, not a request.

create or replace function typed_rupees_to_paise(p_rupees text) returns bigint
language plpgsql immutable set search_path = public as $$
declare v bigint;
begin
  if p_rupees is not null and p_rupees ~ '^[ \t\r\n]*-' then
    raise exception 'The amount must be more than zero.';
  end if;
  if p_rupees is null
     or p_rupees !~ '^[ \t\r\n]*\+?([0-9]{1,9}(\.[0-9]{0,2})?|\.[0-9]{1,2})[ \t\r\n]*$' then
    raise exception 'That isn''t an amount. Use digits and at most two decimals.';
  end if;
  v := (btrim(p_rupees, E' \t\r\n')::numeric * 100)::bigint;
  if v <= 0 then raise exception 'The amount must be more than zero.'; end if;
  return v;
end $$;

revoke all on function typed_rupees_to_paise(text) from public, anon;
grant execute on function typed_rupees_to_paise(text) to authenticated, service_role;

comment on function typed_rupees_to_paise(text) is
  'Rupees as typed -> paise, exactly. Refuses empty, a sign, a third decimal, zero [0043].';

-- ── 4. Moving money to Savings ───────────────────────────────────────────────
--
-- Two legs in one transaction, sharing one transfer_group_id [invariant 6]: a debit on
-- the spending account and a credit on Savings. my_share_minor is 0 on both -- no part
-- of a transfer is spent -- and is_transfer keeps it out of counts_spend whatever
-- my_share says. source = 'transfer' is not 'shortcut' or 'app', so
-- trg_guard_shortcut_category lets a row with no category through, which is right: a
-- transfer is not spending in any category.
--
-- Dated at most a day ahead, as /ingest is, and never at or before either account's
-- opening anchor: a leg inside one account's opening balance and outside the other's
-- would count the money once on one side and not at all on the other.

create or replace function transfer_to_savings(p_rupees text, p_at timestamptz default now())
returns uuid
language plpgsql security invoker set search_path = public as $$
declare
  v_minor bigint := typed_rupees_to_paise(p_rupees);
  v_from  accounts%rowtype;
  v_to    accounts%rowtype;
  v_group uuid := gen_random_uuid();
begin
  if p_at is null then raise exception 'A transfer needs a time.'; end if;
  if p_at > now() + interval '24 hours' then
    raise exception 'A transfer can''t be dated more than a day ahead.';
  end if;

  select * into v_from from accounts where role = 'spending' and is_active;
  if not found then raise exception 'There is no spending account.'; end if;
  select * into v_to from accounts where role = 'savings' and is_active;
  if not found then raise exception 'There is no savings account.'; end if;

  if p_at <= coalesce(v_to.opening_balance_as_of, '-infinity')
     or p_at <= coalesce(v_from.opening_balance_as_of, '-infinity') then
    raise exception 'That transfer is already inside an opening balance. Date it after %.',
      to_char(greatest(v_to.opening_balance_as_of, v_from.opening_balance_as_of)
                at time zone 'Asia/Kolkata', 'DD Mon YYYY HH24:MI "IST"');
  end if;

  insert into transactions
    (occurred_at, amount_minor, my_share_minor, direction, account_id, source, note,
     is_transfer, transfer_group_id)
  values
    (p_at, v_minor, 0, 'debit',  v_from.id, 'transfer', 'To ' || v_to.name,   true, v_group),
    (p_at, v_minor, 0, 'credit', v_to.id,   'transfer', 'From ' || v_from.name, true, v_group);

  return v_group;
end $$;

revoke all on function transfer_to_savings(text, timestamptz) from public, anon;
grant execute on function transfer_to_savings(text, timestamptz) to authenticated, service_role;

comment on function transfer_to_savings(text, timestamptz) is
  'Moves money from the spending account to Savings: two legs, one transfer_group_id, '
  'is_transfer, my_share 0. Returns the group id [0043].';

-- ── 5. Other money into Savings ──────────────────────────────────────────────
--
-- Interest, a gift paid straight into savings -- rare, and kept off the main screens.
-- A credit with no refund_of never counts as spend [FIX-9], my_share 0 says so anyway,
-- and settles_split stays false so the Splitwise position does not move [0015].
-- source = 'savings' for the same reason as 'transfer' above: the row has no category,
-- and the Shortcut guard would refuse a categoryless 'app' row.

create or replace function savings_money_in(p_rupees text, p_at timestamptz default now(),
                                            p_note text default null)
returns uuid
language plpgsql security invoker set search_path = public as $$
declare
  v_minor bigint := typed_rupees_to_paise(p_rupees);
  v_to    accounts%rowtype;
  v_id    uuid;
begin
  if p_at is null then raise exception 'Money in needs a time.'; end if;
  if p_at > now() + interval '24 hours' then
    raise exception 'Money in can''t be dated more than a day ahead.';
  end if;

  select * into v_to from accounts where role = 'savings' and is_active;
  if not found then raise exception 'There is no savings account.'; end if;
  if p_at <= coalesce(v_to.opening_balance_as_of, '-infinity') then
    raise exception 'That is already inside the savings opening balance. Date it after %.',
      to_char(v_to.opening_balance_as_of at time zone 'Asia/Kolkata', 'DD Mon YYYY HH24:MI "IST"');
  end if;

  insert into transactions
    (occurred_at, amount_minor, my_share_minor, direction, account_id, source, note)
  values
    (p_at, v_minor, 0, 'credit', v_to.id, 'savings',
     coalesce(nullif(btrim(p_note), ''), 'Money in'))
  returning id into v_id;

  return v_id;
end $$;

revoke all on function savings_money_in(text, timestamptz, text) from public, anon;
grant execute on function savings_money_in(text, timestamptz, text) to authenticated, service_role;

comment on function savings_money_in(text, timestamptz, text) is
  'A credit into Savings that is not a transfer. Never spend, never a settlement [0043].';

-- ── 6. Forecast settings ─────────────────────────────────────────────────────
--
-- One row. `starts_on` is the Monday the average starts counting from: 31 Aug 2026 is
-- the first full week tracked (the ledger opens on Tuesday 25 Aug). "Start fresh" -- for
-- a move to a new city -- sets it to the current Monday and copies the current figure
-- into `carry_minor`, which is then the forecast until one full week has completed
-- after the reset. With complete weeks to average, carry_minor is ignored.

create table forecast_settings (
  id          boolean primary key default true check (id),   -- exactly one row
  decay       numeric not null default 0.70 check (decay > 0 and decay <= 1),
  starts_on   date    not null check (extract(isodow from starts_on) = 1),
  carry_minor bigint,
  updated_at  timestamptz not null default now()
);

create trigger forecast_settings_touch before update on forecast_settings
  for each row execute function trg_touch_updated_at();

alter table forecast_settings enable row level security;
create policy owner_all on forecast_settings for all to authenticated
  using (true) with check (true);

-- Counting starts this IST Monday; a seed or ledger with older weeks sets starts_on back.
insert into forecast_settings (decay, starts_on, carry_minor)
values (0.70, date_trunc('week', now() at time zone 'Asia/Kolkata')::date, null);

comment on table forecast_settings is
  'One row: the weekly forecast''s decay, the Monday it counts from, and the figure '
  'carried across a reset until a full week has completed [0043].';

-- ── 7. Spend by week ─────────────────────────────────────────────────────────
--
-- Every IST Monday from starts_on to the current week, including weeks with nothing
-- spent -- a quiet week is a week, and leaving it out would raise the average. Spend is
-- the signed share over counts_spend rows, the same figure v_discretionary_txn sums,
-- but not clipped to the goal's horizon. A row dated later this week is charged to this
-- week, as the allowance always did [0005]; a row in a future week is not shown.

create view v_spend_week with (security_invoker = true) as
  with fs as (select starts_on from forecast_settings),
  cw as (select date_trunc('week', now() at time zone 'Asia/Kolkata')::date as d),
  weeks as (
    select gs::date as week_start
    from fs, cw,
         generate_series(fs.starts_on::timestamp, cw.d::timestamp, interval '7 days') gs
  ),
  spend as (
    select date_trunc('week', f.occurred_at at time zone 'Asia/Kolkata')::date as week_start,
           sum(case when f.direction = 'debit' then f.my_share_minor
                    else -f.my_share_minor end) as minor
    from v_txn_feed f, fs
    where f.counts_spend
      and (f.occurred_at at time zone 'Asia/Kolkata')::date >= fs.starts_on
    group by 1
  )
  select w.week_start,
         w.week_start + 6                   as week_end,
         coalesce(s.minor, 0)::bigint       as spend_minor,
         w.week_start < cw.d                as is_complete
  from weeks w
  cross join cw
  left join spend s on s.week_start = w.week_start
  order by w.week_start;

comment on view v_spend_week is
  'Discretionary spend per IST week from forecast_settings.starts_on to this week, '
  'zero weeks included. Built on v_txn_feed.counts_spend [0043].';

-- ── 8. The forecast ──────────────────────────────────────────────────────────
--
--   weekly = Σ decay^age × spend / Σ decay^age     over complete weeks only,
--                                                   age 0 = the last complete week
--
-- The current week is never in the average: it is what the forecast is measured
-- against, and a half-lived week would drag the figure down every Monday morning. With
-- no complete week since starts_on, the figure is carry_minor (null if never set).
-- Rounded half away from zero, which is what round(numeric) does.
--
-- left_this_week_minor is the one subtraction the screen needs, done here so the client
-- never has a second copy of it. It goes negative when the week is over its usual pace;
-- it is not clamped.

create view v_spend_forecast with (security_invoker = true) as
  with fs as (select decay, starts_on, carry_minor from forecast_settings),
  cw as (
    select (now() at time zone 'Asia/Kolkata')::date                    as today,
           date_trunc('week', now() at time zone 'Asia/Kolkata')::date  as week_start
  ),
  done as (
    select w.spend_minor,
           (row_number() over (order by w.week_start desc) - 1)::int as age
    from v_spend_week w
    where w.is_complete
  ),
  -- An aggregate with no GROUP BY returns one row even over no weeks: count 0, sums null.
  avg as (
    select count(*)::int as weeks_used,
           round(sum(power(fs.decay, d.age::numeric) * d.spend_minor)
                 / nullif(sum(power(fs.decay, d.age::numeric)), 0))::bigint as weighted_minor
    from done d, fs
  ),
  this_week as (
    select coalesce(sum(w.spend_minor), 0)::bigint as minor
    from v_spend_week w, cw
    where w.week_start = cw.week_start
  ),
  fig as (
    select case when a.weeks_used > 0 then a.weighted_minor else fs.carry_minor end as weekly_minor,
           a.weeks_used
    from avg a, fs
  )
  select fig.weekly_minor,
         fig.weeks_used,
         fig.weeks_used = 0                                 as uses_carry,
         fs.decay,
         fs.starts_on,
         cw.week_start,
         cw.today,
         tw.minor                                           as spent_this_week_minor,
         fig.weekly_minor - tw.minor                        as left_this_week_minor,
         (8 - extract(isodow from cw.today))::int           as days_left_in_week
  from fig, fs, cw, this_week tw;

comment on view v_spend_forecast is
  'One row: the usual week (decay-weighted mean of complete weeks, or the carry after a '
  'reset), spent this week, what is left at the usual pace, days left including today [0043].';

-- ── 9. Start fresh ───────────────────────────────────────────────────────────
--
-- What the app's "Start fresh" button calls -- for a move to a new city,
-- when the weeks behind say nothing about the weeks ahead. One transaction: read the
-- usual week as it stands, then count from this IST Monday and carry that figure until
-- a full week has completed. Two client calls would leave a window where starts_on had
-- moved and the carry had not, and the forecast would read null.
--
-- Refuses when there is no figure to carry (no complete week and no carry). Pressing it
-- twice in one week carries the same figure: the second read is the first one's carry.
-- The settings row is locked first, so two presses at once run one after the other.

create or replace function start_fresh_forecast() returns bigint
language plpgsql security invoker set search_path = public as $$
declare
  v_monday date := date_trunc('week', now() at time zone 'Asia/Kolkata')::date;
  v_carry  bigint;
begin
  perform 1 from forecast_settings for update;
  if not found then raise exception 'The forecast has no settings row.'; end if;

  select weekly_minor into v_carry from v_spend_forecast;
  if v_carry is null then
    raise exception 'There is no usual week to carry yet.';
  end if;

  update forecast_settings set starts_on = v_monday, carry_minor = v_carry;
  return v_carry;
end $$;

revoke all on function start_fresh_forecast() from public, anon;
grant execute on function start_fresh_forecast() to authenticated, service_role;

comment on function start_fresh_forecast() is
  'Start fresh: count the forecast from this IST Monday, carrying the current usual week '
  'until a full week has completed. Returns the carry; refuses with nothing to carry [0043].';

-- ── 10. What the bank holds on a date you name ───────────────────────────────
--
-- Same signature and columns as 0039, so the app at the previous commit still reads it.
-- Two changes, both because the goal is going:
--   * the spending rate is the usual week / 7 (rounded), not v_goal_projection's
--     average over completed days [0010];
--   * the bank is the spending account only. As 0039 wrote it, `select balance_minor
--     from v_account_balance` returned one row per account, and the cross join below
--     would have answered twice once Savings existed. Savings is not spent from, so
--     what it holds says nothing about what the main account will hold on the 25th.
-- The committed and income terms are 0039's, unchanged.

create or replace function balance_on(as_of date)
returns table (
  asked_for            date,
  days_ahead           int,
  bank_now_minor       bigint,
  avg_daily_minor      bigint,
  discretionary_minor  bigint,
  committed_minor      bigint,
  committed_count      int,
  income_minor         bigint,
  income_count         int,
  projected_minor      bigint
)
language sql stable set search_path = public as $$
  with t as (select (now() at time zone 'Asia/Kolkata')::date as today),
  n as (select greatest(as_of - (select today from t), 0)::int as days),
  bank as (
    select b.balance_minor::bigint as minor
    from v_account_balance b
    join accounts a on a.id = b.account_id
    where a.role = 'spending' and a.is_active
  ),
  -- A scalar subquery, so a missing forecast is a rate of 0 rather than no row at all.
  rate as (
    select coalesce((select round(f.weekly_minor / 7.0) from v_spend_forecast f), 0)::bigint
           as minor
  ),

  -- Committed, from a schedule: every occurrence after today up to the date asked for.
  rec_out as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, t,
         lateral generate_series(r.next_due, as_of,
           case r.cadence
             when 'weekly' then interval '7 days'
             when 'yearly' then interval '1 year'
             else               interval '1 month'
           end) occ
    where r.is_active and r.direction = 'debit'
      and (r.until is null or occ::date <= r.until)
      and occ::date > t.today
  ),

  -- Committed, dated one at a time. left_minor rather than amount_minor, so a pot
  -- counts for what is left in it [0027]. No lower bound on the date [0039]: a scheduled
  -- item is paid by hand [0034], so one dated today or earlier that has not been posted
  -- has not left the bank yet and is still owed.
  plan_out as (
    select coalesce(sum(p.left_minor), 0) as minor, count(*)::int as n
    from v_planned_progress p
    where p.expected_on <= as_of
  ),

  -- Income still to arrive. An occurrence already logged against its rule is not
  -- coming again [0023]; a last-working-day rule lands on that day [0035].
  rec_in as (
    select coalesce(sum(r.amount_minor), 0) as minor, count(*)::int as n
    from recurring_rules r, t,
         lateral generate_series(r.next_due, as_of + 31,
           case r.cadence
             when 'weekly' then interval '7 days'
             when 'yearly' then interval '1 year'
             else               interval '1 month'
           end) occ,
         lateral (select case when r.pay_rule = 'last_working_day'
                              then last_working_day(occ::date)
                              else occ::date end as d) due
    where r.is_active and r.direction = 'credit'
      and (r.until is null or due.d <= r.until)
      and due.d > t.today
      and due.d <= as_of
      and not exists (
        select 1 from transactions x
        where x.direction = 'credit'
          and x.recurring_rule_id = r.id
          and date_trunc(
                case r.cadence when 'weekly' then 'week'
                               when 'yearly' then 'year'
                               else               'month' end,
                x.occurred_at at time zone 'Asia/Kolkata')
              = date_trunc(
                case r.cadence when 'weekly' then 'week'
                               when 'yearly' then 'year'
                               else               'month' end,
                due.d::timestamp))
  )

  select as_of,
         n.days,
         bank.minor,
         rate.minor,
         (rate.minor * n.days)::bigint                          as discretionary_minor,
         (rec_out.minor + plan_out.minor)::bigint               as committed_minor,
         (rec_out.n + plan_out.n)                               as committed_count,
         rec_in.minor::bigint                                   as income_minor,
         rec_in.n                                               as income_count,
         (bank.minor
           - rate.minor * n.days
           - rec_out.minor - plan_out.minor
           + rec_in.minor)::bigint                              as projected_minor
  from n, bank, rate, rec_out, plan_out, rec_in;
$$;
