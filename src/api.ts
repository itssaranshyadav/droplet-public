import { supabase } from "./supabase";
import { num, istDate, mondayOf, addDays, daysInclusive } from "./money";

// Shapes mirror the views exactly. Nothing here recomputes the allowance identity or
// the per-week baseline — both live in SQL, and duplicating them in the client would
// create a second place for them to be wrong.

export type GoalState = {
  name: string;
  target_minor: number | string;
  target_date: string;
  start_date: string;
  baseline_weekly_minor: number | string;
  week_start: string;
  today: string;
  elapsed_weeks: number;
  cumulative_drift_minor: number | string;
  remaining_days: number;
  days_in_week: number;
  days_left_in_week: number;
  allowance_this_week_minor: number | string;
  spent_this_week_minor: number | string;
  is_final_week: boolean;
};

export type DriftRow = {
  week_start: string;
  spend_minor: number | string;
  txn_count: number | string;
  is_elapsed: boolean;
  days_in_week: number;
  prorated_baseline_minor: number | string;
  week_delta_minor: number | string;
  cumulative_drift_minor: number | string;
};

// One row, mirroring v_goal_projection. Everything here is money that has not moved
// yet -- commitments still to post, stipends still to arrive -- joined to the allowance
// identity. None of it is recomputed client-side for the same reason the identity is
// not: there must be exactly one place it can be got wrong.
export type GoalProjection = {
  target_minor: number | string;
  target_date: string;
  baseline_weekly_minor: number | string;
  baseline_daily_minor: number | string;
  horizon_days: number;
  elapsed_days: number;
  // Whole days behind us: start_date through yesterday. Not elapsed_days, which counts
  // today -- averaging a rate over a day still in progress reads low all day and
  // resets every midnight.
  completed_days: number;
  days_to_target: number;
  elapsed_weeks: number;
  cash_minor: number | string;
  splitwise_minor: number | string;
  income_remaining_minor: number | string;
  income_remaining_count: number;
  committed_remaining_minor: number | string;
  committed_remaining_count: number;
  discretionary_remaining_minor: number | string;
  discretionary_spent_minor: number | string;
  discretionary_txn_count: number;
  pool_total_minor: number | string;
  pool_left_minor: number | string;
  spent_before_today_minor: number | string;
  // Null until one full day has passed, rather than a rate inferred from a few hours.
  avg_daily_spend_minor: number | string | null;
  projected_landing_minor: number | string;
  surplus_minor: number | string;
};

export type Txn = {
  id: string;
  occurred_at: string;
  amount_minor: number | string;
  my_share_minor: number | string;
  direction: "debit" | "credit";
  note: string | null;
  source: string;
  is_transfer: boolean;
  recurring_rule_id: string | null;
  planned_transaction_id: string | null;
  refund_of: string | null;
  category_name: string | null;
  // Both decided in SQL by v_txn_feed, not here. Whether a credit nets against spend
  // depends on its parent, and the client can only see parents inside the fetch window
  // -- so it used to guess. The database can always see the parent.
  is_discretionary: boolean;
  counts_spend: boolean;
  // False when someone else paid and you owe them your share [0012]. The spend is
  // yours and counts; the money never left this account, so the balance ignores it.
  affects_balance: boolean;
  // Credits only. True when the money is someone squaring up what they owed you, so
  // it reduces the Splitwise position [0015]. False for money arriving for any other
  // reason, which moves the bank and leaves the position alone.
  settles_split: boolean;
};

// v_net_worth already carries cash, assets and the staleness of the assets reading in
// one row, so the Me tab needs no extra view.
export type NetWorth = {
  net_worth_minor: number | string;
  cash_minor: number | string;
  assets_minor: number | string;
  assets_as_of: string | null;
};

/* The Splitwise reading you confirmed, and what Droplet thinks it should be now.
   ──────────────────────────────────────────────────────────────────────────
   Deliberately NOT what net worth uses. v_net_worth stays on the confirmed
   figure, because that is the only one anyone measured; this is inferred from
   the shared rows logged since, and Splitwise moves for reasons the app never
   sees. Side by side they are a check: a gap means something happened that was
   never logged here.

   No snapshot ever taken means no row, so this is an array like every other
   fetch and the client renders the position without a check.               */
export type SplitwisePosition = {
  confirmed_on: string;
  confirmed_minor: number | string;
  since_minor: number | string;
  expected_minor: number | string;
  moves_since: number;
};

export async function fetchSplitwise(): Promise<SplitwisePosition[]> {
  const { data, error } = await supabase.from("v_splitwise_position").select("*");
  if (error) throw error;
  return assertMoney((data ?? []) as SplitwisePosition[],
    ["confirmed_minor", "since_minor", "expected_minor"], "v_splitwise_position");
}

export async function fetchNetWorth(): Promise<NetWorth[]> {
  const { data, error } = await supabase.from("v_net_worth").select("*");
  if (error) throw error;
  return assertMoney((data ?? []) as NetWorth[],
    ["net_worth_minor", "cash_minor", "assets_minor"], "v_net_worth");
}

// Rupees in, paise stored. The rounding happens here for the same reason the ingest
// endpoint does it server-side: 4.85 * 100 is 484.99999999999994 in IEEE-754.
// Negative is legal and expected -- the position swings either way, and a negative
// reading means you owe the group rather than the other way round.
export async function saveSplitwise(rupees: number): Promise<string> {
  if (!Number.isFinite(rupees)) throw new Error("Not a number");
  const minor = Math.round(rupees * 100);
  if (!Number.isSafeInteger(minor)) throw new Error("Out of range");

  const { data: asset, error: findErr } = await supabase
    .from("assets").select("id").eq("name", "Splitwise").maybeSingle();
  if (findErr) throw findErr;
  if (!asset) throw new Error("No Splitwise asset row exists");

  // Today in IST, matching how every other date in this schema is bucketed.
  const asOf = new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Kolkata" });
  // Upsert, so checking Splitwise twice in a day corrects the reading rather than
  // failing on the (asset_id, as_of) primary key.
  //
  // taken_at is the instant, and it is what v_splitwise_position measures against
  // [0019]. Without it the anchor was a date, so confirming a reading made every
  // row logged later that same day invisible to the derived position -- the check
  // went quiet until midnight, on the day you had just used it.
  const { error } = await supabase
    .from("asset_snapshots")
    .upsert({ asset_id: asset.id, as_of: asOf, value_minor: minor,
              taken_at: new Date().toISOString() },
            { onConflict: "asset_id,as_of" });
  if (error) throw error;
  return asOf;
}

/* The bank balance you confirmed, and what Droplet derives.
   ──────────────────────────────────────────────────────────────────────────
   The counterpart to SplitwisePosition, and the mirror image of it. There the
   confirmed reading IS net worth and the inference is the check; here the
   inference is the balance and the confirmed reading is the check. Neither one
   corrects the other -- `delta_minor` is the size of what leaks past the ledger,
   and a leak that patches itself is not a measurement.

   Null on everything past `derived_minor` when nothing has ever been confirmed,
   which is the shape the view returns rather than a zero it would have invented. */
export type Reconciliation = {
  account_id: string;
  account_name: string;
  derived_minor: number | string;
  checked_at: string | null;
  checked_actual_minor: number | string | null;
  checked_derived_minor: number | string | null;
  checked_delta_minor: number | string | null;
  days_since: number | null;
  moved_since_minor: number | string | null;
};

export async function fetchReconciliation(): Promise<Reconciliation[]> {
  const { data, error } = await supabase.from("v_reconciliation").select("*");
  if (error) throw error;
  return assertMoney((data ?? []) as Reconciliation[],
    ["derived_minor", "checked_actual_minor", "checked_derived_minor",
     "checked_delta_minor", "moved_since_minor"], "v_reconciliation");
}

/* Recording one.
   ──────────────────────────────────────────────────────────────────────────
   `derived_minor` is re-read here rather than taken from the screen. The screen
   is as old as the last refresh, and a reconciliation whose derived side is
   minutes stale reports the delta of an expense logged in between as leakage --
   manufacturing the exact phantom the view exists to catch.

   Insert, not upsert. Splitwise upserts because its snapshot is keyed by day and
   a second reading that day is a correction of the first; a reconciliation is
   stamped at an instant and two in one day are two real measurements. Nothing
   is keyed on them, and the series is what turns one delta into a trend.

   No account argument: this schema has one account and the view returns one row.
   If a second ever appears this throws rather than reconciling an arbitrary one. */
export async function saveReconciliation(rupees: number): Promise<number> {
  if (!Number.isFinite(rupees)) throw new Error("Not a number");
  const actual = Math.round(rupees * 100);
  if (!Number.isSafeInteger(actual)) throw new Error("Out of range");

  const rows = await fetchReconciliation();
  if (rows.length !== 1) {
    throw new Error(rows.length === 0
      ? "No account to reconcile."
      : "More than one account — reconciling needs to name one.");
  }
  const derived = num(rows[0].derived_minor);

  const { error } = await supabase.from("balance_reconciliations").insert({
    account_id: rows[0].account_id,
    actual_minor: actual,
    derived_minor: derived,
    // delta_minor is `generated always as (actual - derived) stored` and cannot be
    // written; letting the database subtract keeps the two from ever disagreeing.
  });
  if (error) throw new Error(error.message);
  return actual - derived;
}

/* Logging from the app.
   ──────────────────────────────────────────────────────────────────────────
   Posts to the same /ingest the Shortcut uses, rather than inserting through
   supabase-js. That endpoint owns rupees-to-paise rounding [invariant 1], strict
   occurred_at parsing, category resolution, the share <= amount check and
   idempotency; reimplementing any of it here would be a second place for it to be
   wrong, and the rounding in particular is specified as server-side only.

   The bearer is the signed-in user's access token, not INGEST_TOKEN. Vite inlines
   every VITE_* value into the bundle, so a shared secret the browser can read is a
   shared secret everyone can read. The function accepts either and stamps
   source = 'app' for this one.

   Three shapes, all expressible here:

     you paid, all yours     { amount }
     you paid, part yours    { amount, my_share }
     someone else paid       { amount: yourShare, affects_balance: false }
     settling up             { amount, my_share: 0 }                             */

export type LogInput = {
  amount: number;                 // rupees
  category: string;
  my_share?: number;              // rupees; 0 is legal and means "not my spending"
  note?: string;
  direction?: "debit" | "credit";
  affects_balance?: boolean;
  settles_split?: boolean;
  occurred_at?: string;
  request_id?: string;
};

export async function logTransaction(input: LogInput): Promise<void> {
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) throw new Error("Signed out. Sign in again to log.");

  const res = await fetch(
    import.meta.env.VITE_SUPABASE_URL + "/functions/v1/ingest",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + session.access_token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(input),
    },
  );

  // The endpoint always answers JSON, never an HTML error page, so this parse is
  // safe -- but a proxy in front of it might not, hence the catch.
  const body = await res.json().catch(() => null);
  if (!res.ok || !body?.ok) throw new Error(ingestError(body?.error, body));
}

// The wire errors are terse by design; the Shortcut only had to distinguish them.
// On screen they need to say what to do about it.
function ingestError(code: unknown, body: unknown): string {
  const extra = body as { valid_categories?: string[] } | null;
  switch (code) {
    case "invalid_amount":
      return "Amount must be a number with at most two decimal places.";
    case "share_exceeds_amount":
      return "Your share cannot be more than the amount.";
    case "settles_split_needs_credit":
      return "Only incoming money can settle what you're owed.";
    case "unknown_category":
      return "No such category" +
        (extra?.valid_categories?.length ? ". Try: " + extra.valid_categories.join(", ") : ".");
    case "committed_category":
      return "That category posts itself on a schedule and cannot be logged by hand.";
    case "invalid_date":
      return "That date could not be read.";
    case "date_too_far_ahead":
      return "That date is more than a day in the future.";
    case "date_too_far_behind":
      return "That date is more than five years ago.";
    case "unauthorized":
      return "Session expired. Sign in again.";
    case "duplicate":
      return "That entry was already logged.";
    default:
      return typeof code === "string" ? code : "Could not save.";
  }
}

/* The one field the app may rewrite.
   ──────────────────────────────────────────────────────────────────────────
   Straight through supabase-js rather than /ingest: that endpoint only inserts,
   and an update path there would need the row id, a second code path and a
   second set of guards for no gain. RLS is the boundary either way.

   Rounded here, which the ingest contract does not permit for the amount --
   but this is the same client-side conversion saveSplitwise already does, and
   the reason the rule exists (the Shortcut cannot do integer arithmetic) does
   not apply to a browser. The database still holds the check that matters:
   `my_share_minor <= amount_minor`. */
export async function updateShare(id: string, rupees: number): Promise<void> {
  if (!Number.isFinite(rupees) || rupees < 0) throw new Error("Not a number");
  const minor = Math.round(rupees * 100);
  if (!Number.isSafeInteger(minor)) throw new Error("Out of range");

  const { error } = await supabase
    .from("transactions")
    .update({ my_share_minor: minor })
    .eq("id", id);
  // 23514 is the check constraint: a share larger than the amount.
  if (error) {
    throw new Error(error.code === "23514"
      ? "Your share cannot be more than the amount."
      : error.message);
  }
}

/* Correcting an amount, and removing a row entirely.
   ──────────────────────────────────────────────────────────────────────────
   These replace refunds. `refund_of` exists and [FIX-9] knows how to net one,
   but nothing could ever write the column, so a returned purchase had no
   expression: logging the money back as "Money in" raises the bank and leaves
   the allowance charged for something you no longer own. Correcting the row in
   place puts the credit back in the week the money was committed rather than
   the week the shop got round to processing it.

   Straight through supabase-js rather than /ingest, for the same reason
   updateShare is: the endpoint only inserts, and RLS is the boundary either
   way. /ingest keeps refusing to CREATE a zero amount -- a freshly logged
   nothing is always a typo -- while an edit may reach zero, where it is a
   deliberate correction made on a screen showing what it does.               */
export async function updateAmount(id: string, rupees: number, shareMinor: number): Promise<void> {
  if (!Number.isFinite(rupees) || rupees < 0) throw new Error("Not a number");
  const minor = Math.round(rupees * 100);
  if (!Number.isSafeInteger(minor)) throw new Error("Out of range");

  // `my_share_minor <= amount_minor` still holds, so lowering the amount below the
  // share has to lower the share in the same statement -- you cannot have eaten more
  // than the bill. Sent together rather than as two updates, so no instant exists in
  // which the pair is invalid and no failure can leave it half-applied.
  const patch: Record<string, number> = { amount_minor: minor };
  if (shareMinor > minor) patch.my_share_minor = minor;

  const { error } = await supabase.from("transactions").update(patch).eq("id", id);
  if (error) throw new Error(error.message);
}

export async function deleteTransaction(id: string): Promise<void> {
  const { error } = await supabase.from("transactions").delete().eq("id", id);
  if (error) throw new Error(error.message);
}

/* Manual commitments: adding one, and cancelling one.
   ──────────────────────────────────────────────────────────────────────────
   The Supabase table editor was P0's way to do both. Committed status comes
   from the link columns [invariant 2], not category, so "add a committed
   expense" means writing a `planned_transactions` row and letting the poster's
   own machinery treat it exactly like the flight or the dinner plan -- no new
   posting path, no new exemption from the allowance.

   Cancelling reuses `until` [0011] rather than deleting: a rule with history
   keeps that history, and next_due is left alone so the row still says what
   the commitment was. Only an unposted one-off, which nothing has referenced
   yet, is removed outright.

   The half neither of those scripts could do without a human running SQL by
   hand: moving the baseline. scripts/change-committed.sql and
   change-goal-target.sql already derive this by hand --
     pool = available - committed - target
     baseline = pool / horizon * 7
   -- spread over the days the allowance can still reach and logged as a
   goal_changes row [FIX-3]. That derivation is reproduced here so adding or
   cancelling a commitment from the app moves the SAME number the same way,
   rather than leaving the allowance stale until someone runs the script.        */

export type RecurringRule = {
  id: string;
  name: string;
  amount_minor: number | string;
  cadence: "monthly" | "weekly" | "yearly";
  next_due: string;
  until: string | null;
};

export type PlannedCommitment = {
  id: string;
  name: string;
  amount_minor: number | string;
  expected_on: string;
  posted: boolean;
};

// Debit only. A cancellable "commitment" is spend, not the stipend -- freeing
// income would need the opposite arithmetic and isn't what this screen is for.
// is_active alone is not "still charging" -- a cancelled rule stays active and
// keeps its history, only `until` stops it [0011]. A rule whose until falls
// before its own next_due will never post again, and belongs off this list:
// otherwise a cancelled rule sits here forever, indistinguishable from a live
// one, and Cancel on it is a silent no-op nobody can tell apart from a bug.
export async function fetchRecurringRules(): Promise<RecurringRule[]> {
  const { data, error } = await supabase.from("recurring_rules")
    .select("id,name,amount_minor,cadence,next_due,until")
    .eq("direction", "debit").eq("is_active", true)
    .order("next_due");
  if (error) throw error;
  return ((data ?? []) as RecurringRule[])
    .filter((r) => !(r.until && r.until < r.next_due));
}

export async function fetchPendingCommitments(): Promise<PlannedCommitment[]> {
  const { data, error } = await supabase.from("planned_transactions")
    .select("id,name,amount_minor,expected_on,posted")
    .eq("direction", "debit").eq("posted", false)
    .order("expected_on");
  if (error) throw error;
  return (data ?? []) as PlannedCommitment[];
}

async function fetchPrimaryGoal(): Promise<{
  id: string; target_minor: number; target_date: string;
  start_date: string; baseline_weekly_minor: number;
}> {
  const { data, error } = await supabase.from("goals")
    .select("id,target_minor,target_date,start_date,baseline_weekly_minor")
    .eq("is_primary", true).single();
  if (error) throw error;
  return {
    id: data.id, target_minor: num(data.target_minor), target_date: data.target_date,
    start_date: data.start_date, baseline_weekly_minor: num(data.baseline_weekly_minor),
  };
}

// The same divisor v_goal_state and both hand-run scripts use: days from the
// current week's effective start through the target, inclusive. A short week
// at either horizon edge is what makes this differ from the full horizon.
function remainingDaysNow(goal: { start_date: string; target_date: string }): number {
  const today = istDate(new Date().toISOString());
  const weekStart = mondayOf(today);
  const effectiveStart = weekStart > goal.start_date ? weekStart : goal.start_date;
  return daysInclusive(effectiveStart, goal.target_date);
}

// Read-only. Lets the Add sheet show what the baseline WOULD become while the
// amount is still being typed, before anything is written.
export async function previewCommittedChange(amountMinor: number, expectedOn: string):
  Promise<{ oldBaseline: number; newBaseline: number; withinHorizon: boolean }> {
  const goal = await fetchPrimaryGoal();
  const withinHorizon = expectedOn <= goal.target_date;
  const oldBaseline = goal.baseline_weekly_minor;
  if (!withinHorizon) return { oldBaseline, newBaseline: oldBaseline, withinHorizon };
  const remainingDays = remainingDaysNow(goal);
  const newBaseline = oldBaseline - Math.round((amountMinor / remainingDays) * 7);
  return { oldBaseline, newBaseline, withinHorizon };
}

// Positive changeMinor = committed spend RISES, baseline falls. Negative =
// committed spend falls (a cancellation), baseline rises. Target is left
// untouched -- cancelling Netflix doesn't change what you're saving for, only
// how much of the same pool is free to spend meanwhile.
async function applyCommittedChange(changeMinor: number, reason: string):
  Promise<{ oldBaseline: number; newBaseline: number }> {
  const goal = await fetchPrimaryGoal();
  const oldBaseline = goal.baseline_weekly_minor;
  if (changeMinor === 0) return { oldBaseline, newBaseline: oldBaseline };

  const remainingDays = remainingDaysNow(goal);
  const newBaseline = oldBaseline - Math.round((changeMinor / remainingDays) * 7);

  const { error: gcErr } = await supabase.from("goal_changes").insert({
    goal_id: goal.id,
    old_target_minor: goal.target_minor, new_target_minor: goal.target_minor,
    old_target_date: goal.target_date, new_target_date: goal.target_date,
    old_baseline_weekly_minor: oldBaseline, new_baseline_weekly_minor: newBaseline,
    reason, effective_at: new Date().toISOString(), applied: true,
  });
  if (gcErr) throw gcErr;

  const { error: upErr } = await supabase.from("goals")
    .update({ baseline_weekly_minor: newBaseline }).eq("id", goal.id);
  if (upErr) throw upErr;

  return { oldBaseline, newBaseline };
}

export async function addCommittedExpense(input: {
  name: string; categoryName: string; amountMinor: number;
  expectedOn: string; postNow: boolean; occurredAt?: string;
}): Promise<{ oldBaseline: number; newBaseline: number; withinHorizon: boolean }> {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new Error("Not a valid amount");
  }
  const [{ data: acct, error: aErr }, { data: cat, error: cErr }] = await Promise.all([
    supabase.from("accounts").select("id").limit(1).single(),
    supabase.from("categories").select("id").eq("name", input.categoryName).single(),
  ]);
  if (aErr) throw aErr;
  if (cErr) throw new Error(`Unknown category "${input.categoryName}"`);
  const goal = await fetchPrimaryGoal();
  const withinHorizon = input.expectedOn <= goal.target_date;

  const { data: planned, error: pErr } = await supabase.from("planned_transactions")
    .insert({
      name: input.name, account_id: acct.id, category_id: cat.id,
      amount_minor: input.amountMinor, direction: "debit",
      expected_on: input.expectedOn, confidence: "certain", posted: input.postNow,
    })
    .select("id").single();
  if (pErr) throw pErr;

  // Posting it now writes the linked transaction in the same step, at whatever
  // instant was chosen -- this is the "control the exact time" case. Scheduled
  // for later, the existing daily poster picks it up on its own at 09:00 IST,
  // same as the flight and the dinner plan already do.
  if (input.postNow) {
    const { error: tErr } = await supabase.from("transactions").insert({
      occurred_at: input.occurredAt ?? new Date().toISOString(),
      posted_at: input.expectedOn,
      amount_minor: input.amountMinor, my_share_minor: input.amountMinor,
      direction: "debit", account_id: acct.id, category_id: cat.id,
      source: "app", planned_transaction_id: planned.id,
    });
    if (tErr) throw tErr;
  }

  const { oldBaseline, newBaseline } = await applyCommittedChange(
    withinHorizon ? input.amountMinor : 0,
    `Added committed expense "${input.name}" (₹${(input.amountMinor / 100).toFixed(2)}) `
      + `due ${input.expectedOn}`,
  );
  return { oldBaseline, newBaseline, withinHorizon };
}

// A JS estimate of how many occurrences fall in [nextDue, horizonEnd], stepping
// the same way generate_series(next_due, target_date, cadence) does in
// v_goal_projection. Feeds a baseline NUDGE, not the poster itself -- the poster
// still runs in Postgres with real interval arithmetic -- so the rare month-end
// edge case this can misjudge (31st rolling into the next month rather than
// clamping) costs at most a few rupees spread across the whole horizon.
function countRemainingOccurrences(nextDue: string, cadence: string, horizonEnd: string): number {
  if (nextDue > horizonEnd) return 0;
  let d = nextDue;
  let n = 0;
  while (d <= horizonEnd) {
    n++;
    const [y, m, day] = d.split("-").map(Number);
    if (cadence === "monthly") d = new Date(Date.UTC(y, m, day)).toISOString().slice(0, 10);
    else if (cadence === "weekly") d = addDays(d, 7);
    else if (cadence === "yearly") d = new Date(Date.UTC(y + 1, m - 1, day)).toISOString().slice(0, 10);
    else break;
  }
  return n;
}

export async function cancelRecurringRule(ruleId: string): Promise<{
  oldBaseline: number; newBaseline: number; freedMinor: number; occurrences: number;
}> {
  const { data: rule, error: rErr } = await supabase.from("recurring_rules")
    .select("id,name,amount_minor,cadence,next_due,until").eq("id", ruleId).single();
  if (rErr) throw rErr;
  const goal = await fetchPrimaryGoal();

  // A rule already due to stop before the goal ends (Rent, past 20 Dec) is not
  // widened by cancelling it sooner.
  const horizonEnd = rule.until && rule.until < goal.target_date ? rule.until : goal.target_date;
  const occurrences = countRemainingOccurrences(rule.next_due, rule.cadence, horizonEnd);
  const freed = occurrences * num(rule.amount_minor);

  // next_due is left alone -- the row still records what the commitment was.
  // Only `until` moves, one day before what would have been its next charge.
  const cutoff = addDays(rule.next_due, -1);
  const { error: uErr } = await supabase.from("recurring_rules")
    .update({ until: cutoff }).eq("id", ruleId);
  if (uErr) throw uErr;

  const { oldBaseline, newBaseline } = await applyCommittedChange(
    -freed,
    `Cancelled "${rule.name}" (${occurrences} occurrence(s), `
      + `₹${(freed / 100).toFixed(2)} freed)`,
  );
  return { oldBaseline, newBaseline, freedMinor: freed, occurrences };
}

export async function deletePendingCommitment(id: string):
  Promise<{ oldBaseline: number; newBaseline: number }> {
  const { data: p, error: fErr } = await supabase.from("planned_transactions")
    .select("id,name,amount_minor,expected_on,posted").eq("id", id).single();
  if (fErr) throw fErr;
  if (p.posted) {
    throw new Error("Already posted — correct or delete the transaction itself instead.");
  }

  const goal = await fetchPrimaryGoal();
  const within = p.expected_on <= goal.target_date;

  const { error: dErr } = await supabase.from("planned_transactions").delete().eq("id", id);
  if (dErr) throw dErr;

  const { oldBaseline, newBaseline } = await applyCommittedChange(
    within ? -num(p.amount_minor) : 0,
    `Removed planned commitment "${p.name}" before it posted `
      + `(₹${(num(p.amount_minor) / 100).toFixed(2)})`,
  );
  return { oldBaseline, newBaseline };
}

/* Marking one paid now, and rescheduling one.
   ──────────────────────────────────────────────────────────────────────────
   Two gaps left after the first pass: nothing could turn an existing scheduled
   one-off into a real transaction on demand -- only the poster, at 09:00 IST,
   or deleting it and starting over through Add -- and nothing could move its
   date without deleting and re-adding it either.

   Neither of these touches the baseline BY ITSELF. The money was already
   counted as committed the moment the row was created; posting it early just
   spends money the baseline already set aside, which is exactly what a
   committed transaction always does [invariant 4]. Rescheduling only moves the
   baseline in the one case that changes what's actually committed: the date
   crossing the goal's horizon, in either direction. Getting this wrong the
   first time -- treating a correction to a wrongly-posted row as a
   cancellation -- is exactly what prompted this pair of functions to exist. */

export async function postPendingCommitmentNow(id: string, occurredAt: string):
  Promise<void> {
  const { data: p, error: fErr } = await supabase.from("planned_transactions")
    .select("id,account_id,category_id,amount_minor,posted").eq("id", id).single();
  if (fErr) throw fErr;
  if (p.posted) throw new Error("Already posted.");

  const today = istDate(new Date().toISOString());
  const { error: uErr } = await supabase.from("planned_transactions")
    .update({ posted: true }).eq("id", id);
  if (uErr) throw uErr;

  const { error: tErr } = await supabase.from("transactions").insert({
    occurred_at: occurredAt, posted_at: today,
    amount_minor: p.amount_minor, my_share_minor: p.amount_minor,
    direction: "debit", account_id: p.account_id, category_id: p.category_id,
    source: "app", planned_transaction_id: p.id,
  });
  if (tErr) throw tErr;
}

export async function reschedulePendingCommitment(id: string, newExpectedOn: string):
  Promise<{ oldBaseline: number; newBaseline: number }> {
  const { data: p, error: fErr } = await supabase.from("planned_transactions")
    .select("id,name,amount_minor,expected_on,posted").eq("id", id).single();
  if (fErr) throw fErr;
  if (p.posted) throw new Error("Already posted — it can't be rescheduled.");

  const goal = await fetchPrimaryGoal();
  const wasWithin = p.expected_on <= goal.target_date;
  const nowWithin = newExpectedOn <= goal.target_date;

  const { error: uErr } = await supabase.from("planned_transactions")
    .update({ expected_on: newExpectedOn }).eq("id", id);
  if (uErr) throw uErr;

  // Same amount, same commitment -- the baseline only moves if this crossed
  // the horizon boundary. Moving out of it frees the amount (committed falls);
  // moving into it commits it (committed rises).
  let change = 0;
  if (wasWithin && !nowWithin) change = -num(p.amount_minor);
  else if (!wasWithin && nowWithin) change = num(p.amount_minor);

  const { oldBaseline, newBaseline } = await applyCommittedChange(
    change,
    `Rescheduled "${p.name}" from ${p.expected_on} to ${newExpectedOn}`
      + (change !== 0 ? " (crossed the horizon)" : ""),
  );
  return { oldBaseline, newBaseline };
}

/* Income: the same self-serve control as commitments, mirrored.
   ──────────────────────────────────────────────────────────────────────────
   v_goal_projection's rec_in excludes a recurring credit's occurrence only if
   a transaction links to it via recurring_rule_id [income-link-fix] -- Credits
   -> "Money in" never sets that link, so a stipend logged there sits in
   `income_remaining` forever even after it's arrived. This is the missing
   write path: logging received income WITH the link, the way a committed
   expense has always been able to link itself.

   Unlike a commitment, logging income never touches the baseline. The pool
   was already computed assuming this money would arrive; its actual arrival
   moves it from "remaining" to "cash" in the projection; the weekly allowance
   was never derived from a promise about exactly when.

   next_due on a CREDIT rule never advances -- post_due_commitments only
   auto-posts debits [0003] -- so it always shows the rule's original first
   occurrence, not "the next one that hasn't arrived". Working that out means
   walking every occurrence from next_due through the horizon and checking
   which months already have a linked credit, the same stepping
   countRemainingOccurrences already does for the debit side. */

export type IncomeRule = {
  id: string;
  name: string;
  amount_minor: number | string;
  cadence: "monthly" | "weekly" | "yearly";
  next_due: string;
  until: string | null;
  nextUnreceivedOn: string | null;
  remainingCount: number;
  remainingMinor: number;
};

export async function fetchIncomeRules(): Promise<IncomeRule[]> {
  const goal = await fetchPrimaryGoal();
  const { data: rules, error: rErr } = await supabase.from("recurring_rules")
    .select("id,name,amount_minor,cadence,next_due,until")
    .eq("direction", "credit").eq("is_active", true)
    .order("next_due");
  if (rErr) throw rErr;
  const active = ((rules ?? []) as IncomeRule[])
    .filter((r) => !(r.until && r.until < r.next_due));
  if (active.length === 0) return [];

  const { data: received, error: xErr } = await supabase.from("transactions")
    .select("recurring_rule_id,occurred_at")
    .eq("direction", "credit").in("recurring_rule_id", active.map((r) => r.id));
  if (xErr) throw xErr;

  return active.map((r) => {
    const receivedMonths = new Set(
      (received ?? [])
        .filter((x) => x.recurring_rule_id === r.id)
        .map((x) => istDate(x.occurred_at).slice(0, 7)),
    );
    const horizonEnd = r.until && r.until < goal.target_date ? r.until : goal.target_date;
    let occ = r.next_due;
    let nextUnreceivedOn: string | null = null;
    let remainingCount = 0;
    while (occ <= horizonEnd) {
      if (!receivedMonths.has(occ.slice(0, 7))) {
        remainingCount++;
        if (nextUnreceivedOn === null) nextUnreceivedOn = occ;
      }
      const [y, m, day] = occ.split("-").map(Number);
      if (r.cadence === "monthly") occ = new Date(Date.UTC(y, m, day)).toISOString().slice(0, 10);
      else if (r.cadence === "weekly") occ = addDays(occ, 7);
      else if (r.cadence === "yearly") occ = new Date(Date.UTC(y + 1, m - 1, day)).toISOString().slice(0, 10);
      else break;
    }
    return {
      id: r.id, name: r.name, amount_minor: r.amount_minor, cadence: r.cadence,
      next_due: r.next_due, until: r.until,
      nextUnreceivedOn, remainingCount, remainingMinor: remainingCount * num(r.amount_minor),
    };
  });
}

export async function logIncomeReceived(input: {
  ruleId: string; amountMinor: number; occurredAt: string;
}): Promise<void> {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new Error("Not a valid amount");
  }
  const [{ data: acct, error: aErr }, { data: cat, error: cErr }] = await Promise.all([
    supabase.from("accounts").select("id").limit(1).single(),
    supabase.from("categories").select("id").eq("name", "Misc").single(),
  ]);
  if (aErr) throw aErr;
  if (cErr) throw cErr;

  const { error } = await supabase.from("transactions").insert({
    occurred_at: input.occurredAt, amount_minor: input.amountMinor,
    my_share_minor: input.amountMinor, direction: "credit",
    account_id: acct.id, category_id: cat.id, source: "app",
    recurring_rule_id: input.ruleId,
  });
  if (error) throw error;
}

export async function fetchGoal(): Promise<GoalState[]> {
  const { data, error } = await supabase.from("v_goal_state").select("*");
  if (error) throw error;
  return assertMoney((data ?? []) as GoalState[],
    ["target_minor", "baseline_weekly_minor", "cumulative_drift_minor",
     "allowance_this_week_minor", "spent_this_week_minor"], "v_goal_state");
}

export async function fetchProjection(): Promise<GoalProjection[]> {
  const { data, error } = await supabase.from("v_goal_projection").select("*");
  if (error) throw error;
  return assertMoney((data ?? []) as GoalProjection[],
    ["cash_minor", "splitwise_minor", "income_remaining_minor",
     "committed_remaining_minor", "discretionary_remaining_minor",
     "discretionary_spent_minor", "spent_before_today_minor", "pool_total_minor",
     "pool_left_minor", "avg_daily_spend_minor", "projected_landing_minor",
     "surplus_minor"], "v_goal_projection");
}

// v_discretionary_monthly, which has existed since 0001 and which no screen read
// until now. Deliberately NOT goal-scoped and not horizon-clipped -- 0008 says
// so explicitly -- which is exactly what makes it the right source for a
// calendar-month comparison, the one question the goal-scoped views cannot
// answer.
export type MonthRow = {
  month: string;               // yyyy-mm-01, IST-bucketed
  spend_minor: number | string;
};

export async function fetchMonthly(): Promise<MonthRow[]> {
  const { data, error } = await supabase
    .from("v_discretionary_monthly")
    .select("*")
    .order("month");
  if (error) throw error;
  return assertMoney((data ?? []) as MonthRow[], ["spend_minor"],
                     "v_discretionary_monthly");
}

export async function fetchDrift(): Promise<DriftRow[]> {
  const { data, error } = await supabase
    .from("v_goal_drift")
    .select("*")
    .order("week_start");
  if (error) throw error;
  return assertMoney((data ?? []) as DriftRow[],
    ["spend_minor", "prorated_baseline_minor", "week_delta_minor",
     "cumulative_drift_minor"], "v_goal_drift");
}

// Sized against the horizon rather than picked round: 117 days of a few logged
// expenses plus ~42 auto-posted commitments lands in the high hundreds, so this has
// headroom without paging. It was 300, which the ledger would have passed around
// November -- and the totals on the Expenses tab sum whatever came back, so they
// would have quietly started reporting a partial sum as the total.
export const TXN_LIMIT = 2000;

// Money arrives from PostgREST as either a JSON number or a string, so it is coerced on
// read. A value that is present but does not parse is corruption, and coercing it to
// zero would understate a total silently -- the one failure mode this app cannot afford.
// Checked here, at the fetch boundary, where Home's catch turns it into a visible
// "Could not load" rather than a blank screen thrown mid-render.
function assertMoney<T extends Record<string, unknown>>(
  rows: T[], keys: (keyof T)[], where: string,
): T[] {
  for (const row of rows) {
    for (const k of keys) {
      const v = row[k];
      if (v === null || v === undefined) continue;
      const n = typeof v === "number" ? v : Number(v);
      if (!Number.isFinite(n)) {
        throw new Error(where + ": " + String(k) + " is not a number (" + JSON.stringify(v) + ")");
      }
    }
  }
  return rows;
}

export async function fetchTxns(): Promise<Txn[]> {
  // v_txn_feed, not transactions: the view carries counts_spend, which is the one place
  // the refund rule lives.
  const { data, error } = await supabase
    .from("v_txn_feed")
    .select(
      "id,occurred_at,amount_minor,my_share_minor,direction,note,source,is_transfer," +
        "recurring_rule_id,planned_transaction_id,refund_of,category_name," +
        "is_discretionary,counts_spend,affects_balance,settles_split",
    )
    .order("occurred_at", { ascending: false })
    .limit(TXN_LIMIT);
  if (error) throw error;
  return assertMoney((data ?? []) as unknown as Txn[],
    ["amount_minor", "my_share_minor"], "v_txn_feed");
}
