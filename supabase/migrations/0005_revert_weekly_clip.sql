-- Reverts the `occurred_at <= now()` clip that 0004 added to v_discretionary_weekly.
--
-- The reasoning behind 0004 was that [FIX-6] clips v_account_balance to now(), so the
-- weekly view "should" match. That reasoning was wrong, and regression.sql caught it:
-- three assertions failed the moment the clip went in, because the suite dates its
-- fixtures into September and November deliberately.
--
-- The two views answer different questions and are right to disagree:
--
--   v_account_balance      how much money is in the account *now*. A row dated
--                          tomorrow has not left the account, so [FIX-6] excludes it.
--   v_discretionary_weekly how much of *this week's* allowance is consumed. The
--                          allowance is a budget for the whole week, not a
--                          spend-to-date. An expense dated Friday is charged against
--                          this week on Wednesday, which is the conservative
--                          direction -- it shows less headroom, never more.
--
-- Nothing further out can leak in either: a row in a later week lands in that week,
-- and unelapsed weeks contribute nothing to drift [FIX-10]; a row past the target
-- date is excluded by the horizon filter [FIX-8].
--
-- The revoke and the search_path pins from 0004 stand. Only this view is restored.

create or replace view v_discretionary_weekly with (security_invoker = true) as
  select w.week_start,
         coalesce(sum(
           case when t.direction = 'debit' then  t.my_share_minor
                else                            -t.my_share_minor
           end), 0) as spend_minor,
         count(t.id) as txn_count
  from v_goal_weeks w
  cross join (select * from goals where is_primary limit 1) g
  left join transactions t
    on date_trunc('week', t.occurred_at at time zone 'Asia/Kolkata')::date = w.week_start
   -- [FIX-8] Clip spend to the goal horizon. Baseline is prorated at both boundary
   -- weeks, spend was not -- so money spent the day before the goal started was
   -- charged against a 6-day baseline while already sitting inside start_balance_minor.
   and (t.occurred_at at time zone 'Asia/Kolkata')::date between g.start_date and g.target_date
   and not t.is_transfer
   and t.recurring_rule_id      is null
   and t.planned_transaction_id is null
   and (t.direction = 'debit' or (
        -- [FIX-9] A refund nets against drift only if its parent was discretionary.
        -- Unfixed, a cancelled flight injects 10,000.00 of phantom underspend.
        t.refund_of is not null and exists (
          select 1 from transactions p
          where p.id = t.refund_of
            and p.recurring_rule_id is null
            and p.planned_transaction_id is null)))
  group by w.week_start;
