-- Spend that never touched your bank.
--
-- Three shapes of shared expense exist. Two of them the schema could already say:
--
--   1. you paid, all yours          amount 500, my_share 500
--   2. you paid, part yours         amount 948, my_share 474
--   3. someone else paid, part      amount ???, my_share 474
--
-- The third had no expression. `amount_minor` means what left this account, and for a
-- dinner your friend put on their card that figure is zero -- but `check
-- (amount_minor > 0)` and `check (my_share_minor <= amount_minor)` both reject a zero
-- amount carrying a non-zero share. So the row could not be written at all, and the
-- spend was invisible: you could eat every meal for a month on other people's cards,
-- owe them thousands, and the weekly allowance would not move.
--
-- Measured on the live ledger the day this was written: the Splitwise position fell
-- 838.48 in a single day with zero transactions logged. That is type 3 leaking.
--
-- The error runs both ways. Type 2 logged at its full amount OVERSTATES spend; type 3
-- not logged at all UNDERSTATES it. The original design leaned on those cancelling --
-- "group spending deliberately alternates, so P oscillates instead of trending" -- and
-- that holds for the lifetime total. It does not hold for any given week, which is the
-- horizon the allowance actually runs on.
--
-- Rather than relax the two amount constraints (which would admit 0.00 rows into the
-- feed and drop a real data-quality guard), a type 3 row now records YOUR SHARE as the
-- amount and flags that the money never moved:
--
--   3. someone else paid, part      amount 474, my_share 474, affects_balance false
--
-- The friend's full 1,000 is not Droplet's business; Splitwise holds it. `amount_minor`
-- keeps meaning the size of the transaction, and `affects_balance` says whether it came
-- out of this account.
--
-- Settling up needs no new column. Paying a friend back is a debit that moves the bank
-- and must NOT charge the allowance a second time, because the consumption was already
-- charged as type 3 -- so it is written with `my_share_minor = 0`, which `check
-- (my_share_minor >= 0)` has always allowed. A friend paying YOU back is a credit with
-- no `refund_of`, which v_txn_feed already excludes from spend [FIX-9].
--
--   settle, you pay them            amount 500, my_share 0,   affects_balance true
--   settle, they pay you   credit   amount 474, my_share 0,   affects_balance true

alter table transactions
  add column affects_balance boolean not null default true;

comment on column transactions.affects_balance is
  'False when the money never left this account: someone else paid and you owe them '
  'your share. Spend still counts through my_share_minor; the bank balance does not '
  'move. True for everything else, including settlements.';

-- A credit that never arrived is not a thing. Guarding it here rather than in the
-- endpoint because the table editor is a write path too.
alter table transactions
  add constraint txn_incoming_must_land
  check (affects_balance or direction = 'debit');

-- ── the only view that changes ───────────────────────────────────────────────
--
-- Every spend aggregate reads my_share_minor and does not care whose card it was, so
-- v_spend, v_discretionary_txn, v_discretionary_weekly, v_discretionary_monthly,
-- v_goal_drift, v_goal_state and v_goal_projection are all untouched and pick type 3
-- up for free.
--
-- The filter belongs in the ON clause, NOT in a WHERE. This is a left join whose whole
-- purpose is to return every account including ones with no transactions; a WHERE
-- clause on the right-hand table turns it into an inner join and an account with only
-- non-balance-affecting rows would vanish from the balance entirely.
--
-- create or replace, not drop: the column list is unchanged, so v_net_worth and
-- v_goal_projection keep working without a recreate and nothing cascades.
create or replace view v_account_balance with (security_invoker = true) as
  select a.id as account_id, a.name, a.type,
         a.opening_balance_minor + coalesce(sum(
           case when t.direction = 'credit' then t.amount_minor else -t.amount_minor end
         ), 0) as balance_minor
  from accounts a
  left join transactions t
    on t.account_id = a.id
   and (a.opening_balance_as_of is null or t.occurred_at > a.opening_balance_as_of)
   and t.occurred_at <= now()          -- [FIX-6] future-dated rows are not current balance
   and t.affects_balance               -- [0012] someone else's card never moved this account
  group by a.id, a.name, a.type, a.opening_balance_minor;

-- ── the feed carries the flag ────────────────────────────────────────────────
--
-- The client needs it to say "someone else paid" on a row whose amount otherwise looks
-- like any other debit.
--
-- affects_balance is APPENDED, after counts_spend, rather than sitting next to
-- is_transfer where it belongs by meaning. create or replace can add columns to the
-- end of a view but cannot insert one in the middle:
--
--   ERROR: 42P16: cannot change name of view column "recurring_rule_id" to "affects_balance"
--
-- Putting it in its natural position would need drop + recreate, and v_discretionary_txn
-- is built on this view, so the drop would cascade to it and to everything reading it.
-- A column in an odd position is a smaller price than a cascade; nothing selects from
-- here by ordinal.
create or replace view v_txn_feed with (security_invoker = true) as
  select t.id,
         t.occurred_at,
         t.amount_minor,
         t.my_share_minor,
         t.direction,
         t.note,
         t.source,
         t.is_transfer,
         t.recurring_rule_id,
         t.planned_transaction_id,
         t.refund_of,
         t.category_id,
         c.name as category_name,
         -- [invariant 2] Commitment is the link columns, never the category.
         (t.recurring_rule_id is null
          and t.planned_transaction_id is null
          and not t.is_transfer)                                        as is_discretionary,
         -- [FIX-9] A credit nets only if it is a refund of a discretionary parent. A
         -- settlement credit carries no refund_of and is excluded, which is what keeps
         -- the Splitwise position out of drift.
         (t.recurring_rule_id is null
          and t.planned_transaction_id is null
          and not t.is_transfer
          and (t.direction = 'debit' or (
               t.refund_of is not null and exists (
                 select 1 from transactions p
                 where p.id = t.refund_of
                   and p.recurring_rule_id is null
                   and p.planned_transaction_id is null))))             as counts_spend,
         t.affects_balance
  from transactions t
  left join categories c on c.id = t.category_id;

-- ── the app is a write path now ──────────────────────────────────────────────
--
-- source = 'app' is the sheet in the PWA; 'shortcut' is the Action Button. Both are
-- discretionary by construction and both must be held to the same rule, so the guard
-- covers them together. Without this, an app row could name a committed-only category
-- and land in drift as if it were yours to control.
-- NOTE: this recreate dropped the search_path pinned by 0004, because `create or
-- replace function` rebuilds a function's settings from the statement. Restored in
-- 0016. Any future recreate must restate it.
create or replace function trg_guard_shortcut_category() returns trigger
language plpgsql as $$
declare allowed boolean;
begin
  if new.source not in ('shortcut', 'app') then return new; end if;
  if new.recurring_rule_id is not null or new.planned_transaction_id is not null then
    raise exception 'shortcut transactions must not carry a commitment link';
  end if;
  select c.discretionary_allowed into allowed from categories c where c.id = new.category_id;
  if allowed is not true then
    raise exception 'category is committed-only and cannot be logged via the Shortcut';
  end if;
  return new;
end $$;
