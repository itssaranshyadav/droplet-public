-- v_net_worth summed asset_snapshots alone and never touched the accounts, so it
-- reported the Splitwise position -- 3,317.33 -- as though it were net worth, while
-- 21,673.76 of actual cash sat outside the number entirely.
--
-- Rebuilt as a single current row: cash + assets. The old shape was a series grouped
-- by snapshot date, which looked like history but was history of one pot only; a real
-- series needs cash reconstructed at each date from the ledger, which is work nothing
-- would display. asset_snapshots keeps every reading, so that series can still be
-- built later if something ever wants to chart it.
--
-- Column set changes, so this is drop-and-create. Verified first that nothing depends
-- on the view: no other view references it, and no app, script or workflow reads it.

drop view if exists v_net_worth;

create view v_net_worth with (security_invoker = true) as
  with latest as (
    -- One reading per asset, the most recent. Without this, an asset snapshotted
    -- weekly would be counted once per snapshot.
    select distinct on (s.asset_id) s.asset_id, s.as_of, s.value_minor
    from asset_snapshots s
    order by s.asset_id, s.as_of desc
  ),
  held as (
    select coalesce(sum(case when a.is_liability then -l.value_minor
                             else                       l.value_minor end), 0) as minor,
           max(l.as_of) as as_of
    from latest l join assets a on a.id = l.asset_id
  ),
  cash as (
    select coalesce(sum(balance_minor), 0) as minor from v_account_balance
  )
  select cash.minor + held.minor as net_worth_minor,
         cash.minor              as cash_minor,
         held.minor              as assets_minor,
         held.as_of              as assets_as_of
  from cash, held
  -- Aggregates with no GROUP BY always return a row, so without this guard an
  -- unauthorised caller would get a row of zeros instead of nothing. Every other
  -- view in this schema returns no rows to anon; this keeps that consistent.
  where exists (select 1 from accounts);

-- assets_as_of is deliberately exposed. The Splitwise figure is typed in by hand
-- whenever the app is checked, so how stale it is changes what the total is worth.
