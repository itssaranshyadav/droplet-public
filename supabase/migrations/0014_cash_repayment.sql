-- Money that comes back to you without going through the bank.
--
-- 0012 added this, with a confident justification that was wrong:
--
--   alter table transactions
--     add constraint txn_incoming_must_land
--     check (affects_balance or direction = 'debit');
--
-- The reasoning was "a credit that never arrived is not a thing". It arrives; it just
-- does not arrive HERE. You cover a 1,000 group bill, 300 of it is yours, and five
-- minutes later a friend hands you 700 in cash. The money is real and in your pocket,
-- but `SBI Expense` is the only account this schema tracks, so nothing about that
-- account changed -- and what has to change is the Splitwise position, which no longer
-- has 700 owed to you.
--
-- That is precisely a credit with affects_balance = false, and the constraint above
-- rejected it. Dropping it.
--
-- The cost is real and worth stating: cash you hold is invisible to net worth. It
-- already was -- there has never been a cash account -- so this records the position
-- correctly without making the net worth gap any worse than it is today. If cash ever
-- needs tracking, that is an `accounts` row of type 'cash', not a column here.
--
-- The one thing the dropped constraint protected against is a credit marked
-- non-landing by mistake. That now shows up where it should: net worth quietly
-- understates, and the reconciliation is what catches it.

alter table transactions drop constraint txn_incoming_must_land;

comment on column transactions.affects_balance is
  'False when the money did not move `SBI Expense`. Two shapes: a debit someone else '
  'paid, where the spend is still yours [0012]; and a credit repaid to you in cash, '
  'where what you are owed falls but no account here changed [0014]. Spend always '
  'follows my_share_minor; only v_account_balance reads this column.';

-- v_splitwise_position needs no change. Its credit branch is already `-amount_minor`
-- regardless of affects_balance, so a cash repayment reduces what you are owed by
-- exactly what you were handed -- which is the whole point, and is why this migration
-- touches one constraint and nothing else.
