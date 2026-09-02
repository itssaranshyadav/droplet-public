-- Not every credit is someone settling up.
--
-- v_splitwise_position [0013] reduced what you are owed by the full amount of ANY
-- credit. That held while settlements were the only credits the app could write, and
-- stops holding the moment money arrives for some other reason: a stipend paid by
-- hand, someone reimbursing you for something never split, a gift. Each of those
-- would have knocked its own value off the position and left the check reporting a
-- gap that no transaction explains -- the same shape of phantom the view exists to
-- surface, manufactured by the view itself.
--
-- Auto-posted income was never at risk: recurring_rule_id is a schedule link, and the
-- position view excludes anything carrying one. Only a manual credit could do it.
--
--   money in        stipend, gift, reimbursement    bank rises, position untouched
--   they settled    what you were owed came back    bank rises, position falls
--
-- Nothing already on the row separates those. my_share_minor is zero for both, and
-- the category cannot decide it -- inferring meaning from the category is the mistake
-- [invariant 2] exists to forbid, and "a settlement is always Food, Travel or Misc"
-- is wrong the first time someone settles a Groceries bill.
--
-- Default false, deliberately. An unflagged settlement leaves the position too high,
-- which surfaces on Plan as a gap you can see and correct; a credit wrongly treated as
-- a settlement drops the position silently. Given the choice, fail toward the visible
-- error. There are no credits in the ledger today, so nothing needs backfilling.

alter table transactions
  add column settles_split boolean not null default false;

comment on column transactions.settles_split is
  'True when a credit is someone squaring up what they owed you, so it reduces the '
  'derived Splitwise position. False for money arriving for any other reason. '
  'Meaningless on a debit, where the position moves by amount_minor - my_share_minor.';

-- Only ever true on incoming money. A debit is you paying, and what that does to the
-- position is already decided by the share.
alter table transactions
  add constraint txn_settles_split_is_incoming
  check (not settles_split or direction = 'credit');

-- ── the credit branch stops being unconditional ─────────────────────────────
--
-- Same view as 0013 with one clause changed: a credit reduces the position only when
-- it says it is a settlement. Everything else is untouched, including the debit branch
-- and the anchor semantics.
create or replace view v_splitwise_position with (security_invoker = true) as
  with anchor as (
    select s.as_of, s.value_minor
    from asset_snapshots s
    join assets a on a.id = s.asset_id
    where a.name = 'Splitwise'
    order by s.as_of desc
    limit 1
  ),
  moves as (
    select case
             -- Their card. Nothing left your account and you owe them your share,
             -- which for these rows IS the amount [0012].
             when not t.affects_balance  then -t.amount_minor
             -- Money back from someone who owed you. A credit that is NOT a
             -- settlement -- income, a gift, a reimbursement -- moves the bank and
             -- leaves the position alone [0015].
             when t.direction = 'credit' then
               case when t.settles_split then -t.amount_minor else 0 end
             -- You paid. Whatever you did not eat, someone owes you. Zero for an
             -- ordinary expense, the whole amount for a settlement you paid.
             else t.amount_minor - t.my_share_minor
           end as delta
    from transactions t
    cross join anchor
    where (t.occurred_at at time zone 'Asia/Kolkata')::date > anchor.as_of
      and not t.is_transfer
      and t.recurring_rule_id      is null
      and t.planned_transaction_id is null
  )
  select anchor.as_of                                             as confirmed_on,
         anchor.value_minor                                       as confirmed_minor,
         coalesce((select sum(delta) from moves), 0)::bigint       as since_minor,
         (anchor.value_minor
           + coalesce((select sum(delta) from moves), 0))::bigint  as expected_minor,
         (select count(*) from moves where delta <> 0)::int        as moves_since
  from anchor;

-- ── the feed carries it ─────────────────────────────────────────────────────
--
-- Appended, for the same reason affects_balance was in 0012: create or replace can
-- add a column to the end of a view but not insert one mid-list, and
-- v_discretionary_txn is built on this view so a drop would cascade.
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
         -- [FIX-9] A credit nets only if it is a refund of a discretionary parent.
         (t.recurring_rule_id is null
          and t.planned_transaction_id is null
          and not t.is_transfer
          and (t.direction = 'debit' or (
               t.refund_of is not null and exists (
                 select 1 from transactions p
                 where p.id = t.refund_of
                   and p.recurring_rule_id is null
                   and p.planned_transaction_id is null))))             as counts_spend,
         t.affects_balance,
         t.settles_split
  from transactions t
  left join categories c on c.id = t.category_id;
