-- Let a transaction be corrected down to nothing, or removed.
--
-- The case this replaces is a refund. Droplet has `refund_of` and [FIX-9] knows how to
-- net a refund against the week it lands in, but nothing could ever write the column --
-- not the Shortcut, not the endpoint, not the app -- so a returned purchase had no
-- expression at all. Logging the money back as "Money in" raises the bank and leaves
-- the allowance charged for something you no longer own.
--
-- Rather than build a second row that cancels the first, the row itself is now
-- editable and deletable. For a single-user ledger that is the better model: a return
-- means the spend did not happen, and correcting it in place puts the credit back in
-- the week the money was actually committed rather than the week the shop got round to
-- processing it. The lost history -- that you bought a thing and sent it back -- is
-- worth less here than the arithmetic being right in the right week.
--
-- `check (amount_minor > 0)` was the only thing standing in the way. It was a real
-- data-quality guard and it is not free to drop: a zero-amount row now renders as
-- 0.00 in the feed, which is exactly what 0012 declined to admit when it chose to
-- encode "someone else paid" with the share as the amount instead of a zero.
--
-- The difference is who writes it. That guard is kept where it still earns its place:
-- /ingest continues to reject an amount of zero, because a freshly logged nothing is
-- always a typo. Only an edit can reach zero, where it is a deliberate correction and
-- visible on the screen making it.
--
-- >= 0 rather than no check at all: a negative amount has no meaning anywhere in this
-- schema. Direction carries the sign.

alter table transactions drop constraint transactions_amount_minor_check;

alter table transactions
  add constraint transactions_amount_minor_check check (amount_minor >= 0);

comment on column transactions.amount_minor is
  'What moved, in paise, unsigned -- direction carries the sign. Zero is legal only as '
  'a correction: a purchase returned in full, edited down in place rather than '
  'cancelled by a second row. /ingest still refuses to create one [0017].';

-- my_share_minor <= amount_minor still holds, and now bites in a new place: editing an
-- amount downward can strand a share above it. The client lowers the share in the same
-- statement, so the pair never crosses; the constraint is what makes that mandatory
-- rather than merely advisable.
