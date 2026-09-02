-- The bank balance, checked rather than trusted.
--
-- Same idiom as v_splitwise_position, and for the same reason. `v_account_balance` is
-- an inference: opening balance plus every row Droplet was told about. It is exact only
-- to the extent the ledger is complete, and the things that escape it have no logging
-- moment at all -- bank fees, interest credits, a card hold settling at a different
-- amount than it was authorised for, and above all an expense simply never logged.
--
-- `balance_reconciliations` has existed since 0001 and holds exactly one row, written
-- by hand. PRD §7 is explicit that this is a MEASUREMENT and not a correction: nothing
-- here adjusts the balance, and no view reads the delta into any other figure. Writing
-- a reconciliation that moved the balance would destroy the one thing it is for --
-- delta_minor is the size of the leak, and a leak that silently patches itself is not
-- measurable. Under ~100.00 a month means the drift figure is trustworthy; 2,000.00
-- means something structural is wrong, and it is worth knowing in October rather than
-- in December.
--
-- Two figures the client cannot work out for itself:
--
--   days_since         how stale the last check is
--   moved_since_minor  how much has flowed through the account since it, which is what
--                      decides whether a stale check still means anything. A delta
--                      measured six weeks and 40,000.00 ago says less about today than
--                      the same delta measured over 2,000.00.
--
-- Both are null when nothing has ever been confirmed, which is the same shape
-- v_splitwise_position returns with no snapshot: the client says "never checked"
-- rather than rendering a zero it would have invented.
--
-- moved_since_minor compares timestamptz to timestamptz, with no IST cast. That is
-- deliberate and differs from v_splitwise_position, whose anchor is a date and has to
-- be cast. A reconciliation is stamped at the instant you read the bank app, so the
-- boundary that matters is that instant -- casting it to an IST date would re-include
-- everything logged earlier the same day, which is [FIX-1] in a second place.

create view v_reconciliation with (security_invoker = true) as
  select b.account_id,
         b.name                       as account_name,
         b.balance_minor              as derived_minor,
         r.as_of                      as checked_at,
         r.actual_minor               as checked_actual_minor,
         r.derived_minor              as checked_derived_minor,
         r.delta_minor                as checked_delta_minor,
         case when r.as_of is null then null else
           ((now() at time zone 'Asia/Kolkata')::date
            - (r.as_of at time zone 'Asia/Kolkata')::date)
         end                          as days_since,
         case when r.as_of is null then null else (
           select coalesce(sum(case when t.direction = 'credit' then t.amount_minor
                                    else -t.amount_minor end), 0)::bigint
           from transactions t
           where t.account_id = b.account_id
             and t.occurred_at > r.as_of
             and t.occurred_at <= now()     -- [FIX-6], as in v_account_balance
             and t.affects_balance          -- [0012] someone else's card never moved this
         ) end                         as moved_since_minor
  from v_account_balance b
  left join lateral (
    -- One reading per account, the most recent. Every earlier row stays in the table:
    -- the series is the point, since one delta is a number and four are a trend.
    select x.as_of, x.actual_minor, x.derived_minor, x.delta_minor
    from balance_reconciliations x
    where x.account_id = b.account_id
    order by x.as_of desc
    limit 1
  ) r on true;

comment on view v_reconciliation is
  'The derived bank balance beside the last figure read off the bank, and how stale '
  'that reading is. A measurement, never a correction: nothing here adjusts the '
  'balance, because delta_minor is the size of the leak and a leak that patches '
  'itself cannot be measured.';

-- Not auto-exposed to the Data API roles under the current always-revoked default, so
-- the grant has to be said out loud -- unlike a create or replace, which inherits what
-- the view already had. The app also INSERTs reconciliations, but it does that against
-- the base table, which carries its policy from 0002.
grant select on v_reconciliation to anon, authenticated, service_role;
