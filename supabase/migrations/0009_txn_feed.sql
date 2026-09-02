-- The client stops deciding what counts as spend.
--
-- 0008 collapsed four copies of the discretionary rule into v_discretionary_txn, but
-- one copy survived in the browser: src/totals.ts had to look up a refund's parent to
-- know whether the credit nets. That worked only while the parent was inside the 2,000
-- row fetch window. Outside it the client guessed -- conservatively, but a guess, and
-- one that would start diverging from the weekly chart as the ledger grew.
--
-- v_txn_feed carries the answer instead. counts_spend is the same predicate the weekly
-- view uses, evaluated in the database where every parent is reachable, so the client
-- only has to add up rows that are already marked.
--
-- No horizon filter here on purpose: the Recent feed shows every transaction, committed
-- ones included. The goal horizon is applied by whoever is aggregating.

create view v_txn_feed with (security_invoker = true) as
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
                   and p.planned_transaction_id is null))))             as counts_spend
  from transactions t
  left join categories c on c.id = t.category_id;

-- Rebased on the feed so the predicate exists exactly once in the whole system. Column
-- list is unchanged, so everything downstream is untouched.
create or replace view v_discretionary_txn with (security_invoker = true) as
  select f.id,
         f.occurred_at,
         (f.occurred_at at time zone 'Asia/Kolkata')::date                  as ist_date,
         date_trunc('week', f.occurred_at at time zone 'Asia/Kolkata')::date as week_start,
         f.category_id,
         case when f.direction = 'debit' then  f.my_share_minor
              else                            -f.my_share_minor
         end                                                                as signed_minor
  from v_txn_feed f
  cross join (select * from goals where is_primary limit 1) g
  where f.counts_spend
    -- [FIX-8] Baseline is prorated at the boundary weeks; spend must be clipped to the
    -- same horizon or money spent before the goal opened is charged against it twice.
    and (f.occurred_at at time zone 'Asia/Kolkata')::date
          between g.start_date and g.target_date;
