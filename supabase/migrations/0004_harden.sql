-- Two holes found by a security and correctness pass after the build order finished.
-- Both were reproduced against the live project before being fixed here.

-- ── 1. post_due_commitments() was callable by anon ──────────────────────────
--
-- It is `security definer`, so it runs with the owner's rights and ignores RLS, and
-- PostgREST publishes every function in `public` at /rest/v1/rpc/<name>. The caller
-- also chooses `as_of`. A single unauthenticated request carrying a far-future date
-- posts every outstanding commitment at once: measured at 128 transactions totalling
-- 3,86,559.00 rupees, every recurring rule's next_due advanced years forward, every
-- planned row marked posted. The anon key ships inside the client bundle by design,
-- so this was open to anyone who read the page source, and none of it is reversible
-- without restoring from a backup.
--
-- 0003 revoked cron_health() from public/anon/authenticated and did not do the same
-- for the function that *writes*. Same treatment now.
--
-- pg_cron runs its job as the database owner, which these revokes do not affect, so
-- the 09:00 IST auto-post is untouched.
revoke all on function post_due_commitments(date) from public, anon, authenticated;
grant execute on function post_due_commitments(date) to service_role;

-- ── 2. v_discretionary_weekly counted spend that had not happened yet ───────
--
-- [FIX-6] clipped v_account_balance to `occurred_at <= now()` so a future-dated row
-- cannot move today's balance. The weekly view never got the same clip, so the two
-- disagreed with each other: a row dated two days ahead left the balance correct
-- while raising spent_this_week from 1,169.90 to 6,169.90 and cutting the allowance
-- by the same amount.
--
-- Reachable from the phone, not only by hand: docs/ingest-contract.md accepts a
-- client-supplied `occurred_at` and sets no upper bound on it.
--
-- Only this view is clipped. v_discretionary_monthly shares the property but not the
-- consequence -- it buckets by month and never feeds the allowance identity, so a
-- future-dated row lands in a future month, which is where it belongs.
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
   -- weeks, spend was not.
   and (t.occurred_at at time zone 'Asia/Kolkata')::date between g.start_date and g.target_date
   -- New: match [FIX-6]. Spend that has not happened cannot reduce this week's
   -- allowance while leaving the balance alone.
   and t.occurred_at <= now()
   and not t.is_transfer
   and t.recurring_rule_id      is null
   and t.planned_transaction_id is null
   and (t.direction = 'debit' or (
        -- [FIX-9] A refund nets against drift only if its parent was discretionary.
        t.refund_of is not null and exists (
          select 1 from transactions p
          where p.id = t.refund_of
            and p.recurring_rule_id is null
            and p.planned_transaction_id is null)))
  group by w.week_start;

-- ── 3. Pin search_path on the two trigger functions ─────────────────────────
-- Supabase's advisor flags both as `function_search_path_mutable`. Neither is
-- security definer, so the exposure is small, but a mutable search_path on a
-- function that resolves `categories` unqualified is worth closing while we are here.
alter function trg_touch_updated_at() set search_path = public;
alter function trg_guard_shortcut_category() set search_path = public;
