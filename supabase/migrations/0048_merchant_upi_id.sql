-- 0048: a merchant can be a UPI payee, and remembers its category.
--
-- The pay-and-log Shortcut scans a UPI QR (upi://pay?pa=...&pn=...), logs the payment
-- through /ingest, then opens Google Pay with the payee and amount filled in. The payee
-- is identified by its UPI ID (`pa`), not by its display name (`pn`): two friends can
-- both be "Rahul", and a shop's display name changes while its UPI ID does not.
--
-- `merchants.default_category_id` has existed since 0001 and nothing wrote it. /ingest
-- now sets it to the category of the latest QR payment to that payee, and the Shortcut's
-- menu offers it first next time.
--
-- Stored lower-case: UPI IDs are case-insensitive, and a plain unique constraint (rather
-- than one on lower(upi_id)) is what lets /ingest look a payee up with an equality.

alter table merchants
  add column upi_id text unique
    check (upi_id = lower(upi_id) and length(upi_id) between 3 and 256);

comment on column merchants.upi_id is
  'UPI ID (pa) of a payee scanned by the pay-and-log Shortcut, lower-case. Null for merchants named by hand.';
