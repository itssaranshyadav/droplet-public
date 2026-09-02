-- What Droplet thinks the Splitwise position should be, versus what you last told it.
--
-- Same idiom the bank balance already uses: a confirmed anchor plus everything since.
-- `accounts` has opening_balance_minor and opening_balance_as_of; `asset_snapshots` has
-- a reading and a date. Both are "a figure someone measured, and a running total of
-- what has happened since". This view is the second one, made explicit.
--
-- Every shared row implies a movement in what you are owed, and 0012 gave the schema
-- enough columns to work it out:
--
--   you paid 948, your share 474    others owe you 474        +(amount - share)
--   someone else paid, share 500    you owe them 500          -amount
--   you settle up, 500              you owe 500 less          +(amount - 0)
--   they settle up, 474 credit      they owe 474 less         -amount
--   ordinary expense, share=amount  nothing shared            0
--
-- Committed rows are excluded by the link columns. Rent has never been split.
--
-- NET WORTH DOES NOT USE THIS. v_net_worth stays on the last reading you confirmed,
-- because that is the only figure anyone measured -- this one is inferred from what
-- Droplet happens to know about, and Splitwise moves for reasons it never sees: a
-- friend adding an expense you are in, a settlement between two other people, a bill
-- entered there and never logged here. Feeding an inference into net worth would make
-- it drift silently. Sitting beside the confirmed figure, the same inference is a
-- check: when the two disagree, something happened that Droplet was not told about.
--
-- Backdating stays correct without special handling. A row dated on or before the
-- anchor is already inside the figure you confirmed, so the filter excludes it. An
-- implementation that instead wrote a snapshot on every log would double-count exactly
-- those rows.

create view v_splitwise_position with (security_invoker = true) as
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
             -- Money came back to you: a settlement received, or a refund. Either way
             -- what you are owed falls by it.
             when t.direction = 'credit' then -t.amount_minor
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

-- No snapshot at all means no row, which is the same shape every other view in this
-- schema returns to a caller with nothing to show. The client renders the position
-- without a check rather than inventing a zero anchor.

comment on view v_splitwise_position is
  'Confirmed Splitwise reading plus the movement implied by every shared transaction '
  'logged since. A check on the confirmed figure, never a replacement: v_net_worth '
  'deliberately keeps using the reading you measured.';

-- New views are not auto-exposed to the Data API roles under the current
-- always-revoked default, so this needs saying out loud -- unlike a create or replace,
-- which inherits the grants the view already had. SELECT only: nothing writes here,
-- and the older views carry their full grant set from a Supabase default that has
-- since been retired rather than from anything deliberate.
grant select on v_splitwise_position to anon, authenticated, service_role;
