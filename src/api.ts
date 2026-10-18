import { supabase } from "./supabase";
import { num, istDate, mondayOf, addDays, addMonths, lastWorkingDay, daysInclusive } from "./money";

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
  // What a READING disagreed by [0032]. Zero when the last figure you entered
  // matched what Droplet derived at that instant, and it stays zero however many
  // rows are logged afterwards -- which is what makes it worth showing.
  unexplained_minor: number | string;
  // unexplained + since. Kept for the regression suite and for anything that wants
  // the whole distance between the reading and the derivation.
  gap_minor: number | string;
};

export async function fetchSplitwise(): Promise<SplitwisePosition[]> {
  const { data, error } = await supabase.from("v_splitwise_position").select("*");
  if (error) throw error;
  return assertMoney((data ?? []) as SplitwisePosition[],
    ["confirmed_minor", "since_minor", "expected_minor", "unexplained_minor"],
    "v_splitwise_position");
}

export async function fetchNetWorth(): Promise<NetWorth[]> {
  const { data, error } = await supabase.from("v_net_worth").select("*");
  if (error) throw error;
  return assertMoney((data ?? []) as NetWorth[],
    ["net_worth_minor", "cash_minor", "assets_minor"], "v_net_worth");
}

/* Saving a Splitwise reading [0042].
   ──────────────────────────────────────────────────────────────────────────
   One call to the database, and the phone supplies the FIGURE and nothing else. It
   used to upsert the snapshot itself with `taken_at: new Date().toISOString()` -- the
   phone's clock -- while every row and adjustment it is compared against is stamped by
   the server's. A phone a few seconds behind put a reading before a change it was taken
   after, and the change counted twice: delete a wrong row, save the reading straight
   away, and the position moved a second time.

   So the function does the lot, in one transaction: parses the rupees exactly as typed
   (a third decimal is refused rather than rounded away [invariant 1]), re-reads what
   Droplet derives at write time rather than trusting the screen [0025] -- otherwise
   a stale tab left across a correction can count the corrected position twice --
   and dates and stamps the reading with its own clock, in IST. A second reading the same
   day replaces the first. Negative is legal and expected: the position swings either
   way, and a negative reading means you owe the group.

   Nothing here may write `taken_at` or `as_of`. scripts/reading-clock-test.mjs reads this
   function out of the source and fails the build if either comes back. */
export async function saveSplitwise(rupees: string): Promise<string> {
  const { data, error } = await supabase.rpc("save_splitwise_reading", { p_rupees: rupees });
  if (error) throw new Error(error.message);
  return String(data);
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
   but saveReconciliation and the others here do the same client-side conversion
   (saveSplitwise stopped when it became a server call [0042]), and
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

/* Deleting the payment of a scheduled item [0038].
   ──────────────────────────────────────────────────────────────────────────
   A one-off is three records -- the planned row, the payment and a baseline movement --
   and "Delete this entry" removed one of them. The row stayed, marked posted with
   nothing linked, and the baseline kept its deduction, so re-adding the purchase
   deducted a second time (Earphones, 5 Oct 2026). Deleting a payment is now one of two
   decisions: cancel the commitment (the row goes, the baseline gets back what it holds)
   or keep it scheduled (back on the pending list, baseline untouched). */
export type PaymentCommitment = {
  id: string; name: string; expected_on: string;
  isPot: boolean;
  /** Payments linked to it, this one included. */
  payments: number;
  /** Whether it can say "on Splitwise" when it is posted again [0037]. */
  splitwisePayable: boolean;
  /** What the baseline is holding for it, and what cancelling would do to the baseline. */
  heldMinor: number;
  oldBaseline: number; newBaseline: number;
  /** False past the goal date, or with no days left to spread it over: nothing is freed. */
  withinHorizon: boolean;
};

export async function fetchPaymentCommitment(plannedId: string): Promise<PaymentCommitment | null> {
  const { data: p, error } = await supabase.from("planned_transactions")
    .select("id,name,expected_on,is_pot,splitwise_payable").eq("id", plannedId).maybeSingle();
  if (error) throw error;
  if (!p) return null;
  const { count, error: cErr } = await supabase.from("transactions")
    .select("id", { count: "exact", head: true }).eq("planned_transaction_id", plannedId);
  if (cErr) throw cErr;
  const held = p.is_pot ? 0 : await plannedBaselineHeld(plannedId);
  // The same arithmetic cancel_planned_commitment applies: held * 7 / remaining_days,
  // rounded half away from zero, and nothing at all past the goal date or with no days
  // left to spread it over [0038]. Not previewCommittedChange: it rounds a negative half
  // the other way and has no such guard.
  const goal = await fetchPrimaryGoal();
  const remaining = remainingDaysNow(goal);
  const frees = !p.is_pot && p.expected_on <= goal.target_date && remaining >= 1 && held > 0;
  return {
    id: p.id, name: p.name, expected_on: p.expected_on, isPot: p.is_pot,
    payments: count ?? 0, splitwisePayable: p.splitwise_payable, heldMinor: held,
    oldBaseline: goal.baseline_weekly_minor,
    newBaseline: goal.baseline_weekly_minor + (frees ? roundHalfAway((held * 7) / remaining) : 0),
    withinHorizon: frees,
  };
}

export type PaymentDeleted = {
  kind: "cancelled" | "rescheduled" | "draw" | "payment";
  freedMinor: number; oldBaseline: number; newBaseline: number; name: string;
};

export async function deleteCommittedPayment(txnId: string, cancel: boolean):
  Promise<PaymentDeleted> {
  const { data, error } = await supabase.rpc("delete_committed_payment",
    { p_txn: txnId, p_cancel: cancel });
  if (error) throw new Error(error.message);
  const r = (Array.isArray(data) ? data[0] : data) as Record<string, unknown>;
  return {
    kind: r.kind as PaymentDeleted["kind"],
    freedMinor: num(r.freed_minor as number),
    oldBaseline: num(r.old_baseline_minor as number),
    newBaseline: num(r.new_baseline_minor as number),
    name: String(r.planned_name ?? ""),
  };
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
  /* Whether the sheet offers "On Splitwise" for this item [0037]. A scope, not a rule
     about what a Splitwise posting means: RentoMojo and the dinner pot. */
  splitwise_payable: boolean;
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

// Pots are excluded [0027]. Every control on a pending row here acts on the WHOLE
// amount -- post it, move it, remove it -- and none of the three means anything for a
// ceiling that is drawn down in parts: posting one would charge the full ceiling on
// top of what has already been paid out of it.
export async function fetchPendingCommitments(): Promise<PlannedCommitment[]> {
  const { data, error } = await supabase.from("planned_transactions")
    .select("id,name,amount_minor,expected_on,posted,splitwise_payable")
    .eq("direction", "debit").eq("posted", false).eq("is_pot", false)
    .order("expected_on");
  if (error) throw error;
  return (data ?? []) as PlannedCommitment[];
}

/* A pot: one committed row paid in instalments rather than posted whole [0027].
   ──────────────────────────────────────────────────────────────────────────
   The dinner plan is the case it was built for. The money was subtracted before the
   baseline was computed, so drawing on it must not touch the allowance [invariant 4]
   -- which is exactly what a committed row does, and why each payment carries
   `planned_transaction_id` rather than being an ordinary expense in a Dinner
   category. Commitment is the link column, never the category [invariant 2]. */
export type Pot = {
  id: string;
  name: string;
  expected_on: string;
  amount_minor: number | string;
  drawn_minor: number | string;
  left_minor: number | string;
  over_minor: number | string;
  draw_count: number;
  last_drawn_on: string | null;
  splitwise_payable: boolean;
};

export async function fetchPots(): Promise<Pot[]> {
  const { data, error } = await supabase.from("v_planned_progress")
    .select("id,name,expected_on,amount_minor,drawn_minor,left_minor,over_minor,draw_count,last_drawn_on,splitwise_payable")
    .eq("is_pot", true).order("expected_on");
  if (error) throw error;
  return (data ?? []) as Pot[];
}

/* Drawing on a pot. Committed by the link column, so it never reaches drift and
   never moves the allowance.

   Overdrawing is allowed on purpose: the payment really happened, and refusing it
   would leave the ledger asserting less money left the bank than did. What the
   overshoot means is that the ceiling was set too low, which is a change to how much
   is committed -- scripts/change-committed.sql, not a silent clamp here.

   my_share_minor equals amount_minor, as it does for every committed row: the
   auto-poster writes both from the one figure on the rule.

   `onSplitwise` is a payment someone else made and you owe your share of [0037]: the
   amount is your share, the bank does not move (affects_balance false), the Splitwise
   position falls by it, and it still counts against the pot because it carries the same
   link column. The sheet only offers it where the pot says it is shareable. */
export async function logPotPayment(potId: string, rupees: number, date: string,
  onSplitwise = false): Promise<void> {
  if (!Number.isFinite(rupees) || rupees <= 0) throw new Error("Not a number");
  const minor = Math.round(rupees * 100);
  if (!Number.isSafeInteger(minor)) throw new Error("Out of range");

  const { data: p, error: fErr } = await supabase.from("planned_transactions")
    .select("id,account_id,category_id,is_pot,posted").eq("id", potId).single();
  if (fErr) throw fErr;
  if (!p.is_pot) throw new Error("Not a pot.");
  if (p.posted) throw new Error("This pot is closed.");

  const today = istDate(new Date().toISOString());
  const { error } = await supabase.from("transactions").insert({
    // A naive string is parsed in the session timezone, and that is UTC -- the fixed
    // offset is what keeps an IST date an IST date [4 Sep 2026]. Today is left to the
    // column's own default, which is a real instant rather than one invented for it.
    ...(date === today ? {} : { occurred_at: `${date}T12:00:00+05:30` }),
    posted_at: date,
    amount_minor: minor, my_share_minor: minor, direction: "debit",
    account_id: p.account_id, category_id: p.category_id,
    source: "app", planned_transaction_id: p.id,
    affects_balance: !onSplitwise,
  });
  if (error) throw error;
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

/* `affectsBalance` false is a one-off that went on Splitwise rather than through your
   account -- a flight a friend booked, your share of it owed rather than paid. It is
   committed either way, because what makes it committed is the link column and what
   makes it a one-off is the decision, neither of which is about whose card it was
   [invariant 2]. The bank does not move; the position does, once 0030 stopped
   excluding planned rows from it. Settling it later is an ordinary settlement row. */
export async function addCommittedExpense(input: {
  name: string; categoryName: string; amountMinor: number;
  expectedOn: string; postNow: boolean; occurredAt?: string; affectsBalance?: boolean;
  /* Your part of a bill you paid in full. Defaults to the whole amount, which is
     every case that existed before [18 Sep 2026].

     The two figures do different jobs and this is the one place a one-off can make
     them differ. `amount_minor` is what left the account and is what the bank falls
     by; `my_share_minor` is what was actually spent [invariant 5]. So a 3,000 dinner
     you covered with 1,000 of it yours drops the balance 3,000, raises what you are
     owed by 2,000, and commits 1,000 -- because 1,000 is what the goal has to pay
     for. Committing the whole 3,000 would take the other two thousand out of the
     weekly allowance twice over: once now, and again when it comes back as a
     settlement credit that no baseline ever hears about. */
  myShareMinor?: number;
}): Promise<{ oldBaseline: number; newBaseline: number; withinHorizon: boolean }> {
  if (!Number.isSafeInteger(input.amountMinor) || input.amountMinor <= 0) {
    throw new Error("Not a valid amount");
  }
  const shareMinor = input.myShareMinor ?? input.amountMinor;
  // Above zero: the commitment IS the share, and planned_transactions refuses a
  // non-positive amount. A one-off none of which is yours commits nothing, so it
  // belongs on Add Expense or Settle up rather than here.
  if (!Number.isSafeInteger(shareMinor) || shareMinor <= 0
      || shareMinor > input.amountMinor) {
    throw new Error("Your share must be above zero and no more than the amount");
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
      // The commitment is your share, not the bill. See myShareMinor above.
      amount_minor: shareMinor, direction: "debit",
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
      amount_minor: input.amountMinor, my_share_minor: shareMinor,
      direction: "debit", account_id: acct.id, category_id: cat.id,
      source: "app", planned_transaction_id: planned.id,
      affects_balance: input.affectsBalance ?? true,
    });
    if (tErr) throw tErr;
  }

  const { oldBaseline, newBaseline } = await applyCommittedChange(
    withinHorizon ? shareMinor : 0,
    `Added committed expense "${input.name}" (₹${(shareMinor / 100).toFixed(2)}`
      + (shareMinor !== input.amountMinor
        ? ` of ₹${(input.amountMinor / 100).toFixed(2)}, the rest someone else's`
        : "")
      + `) due ${input.expectedOn}`,
  );
  return { oldBaseline, newBaseline, withinHorizon };
}

// A JS estimate of how many occurrences fall in [nextDue, horizonEnd], stepping
// the same way generate_series(next_due, target_date, cadence) does in
// v_goal_projection. Feeds a baseline NUDGE, not the poster itself -- the poster
// still runs in Postgres with real interval arithmetic. Month steps clamp to the end
// of the month, as Postgres does; they used to roll a 31st into the next month.
function countRemainingOccurrences(nextDue: string, cadence: string, horizonEnd: string): number {
  if (nextDue > horizonEnd) return 0;
  let d = nextDue;
  let n = 0;
  while (d <= horizonEnd) {
    n++;
    if (cadence === "monthly") d = addMonths(d, 1);
    else if (cadence === "weekly") d = addDays(d, 7);
    else if (cadence === "yearly") d = addMonths(d, 12);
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
  // What the baseline holds for it, which differs from the amount once a change has
  // been left alone [0036].
  const held = within ? await plannedBaselineHeld(id) : 0;

  const { error: dErr } = await supabase.from("planned_transactions").delete().eq("id", id);
  if (dErr) throw dErr;

  const { oldBaseline, newBaseline } = await applyCommittedChange(
    within ? -held : 0,
    `Removed planned commitment "${p.name}" before it posted `
      + `(₹${(held / 100).toFixed(2)})`,
  );
  return { oldBaseline, newBaseline };
}

/* Redeciding a scheduled one-off's amount, and posting it [0036].
   ──────────────────────────────────────────────────────────────────────────
   The amount on a planned row is a forecast -- tax moves it, a bill is revised --
   and "Post now" used to write the forecast as though it were the bill. Posting now
   goes through change_planned_amount, which does the whole thing in one transaction:
   the log row, the new amount, the transaction if one is being posted, and the
   baseline move if one was asked for.

   Two decisions, kept apart. EVERY change is logged. The baseline moves only when
   asked, and the sheet only defaults to asking for a change worth moving it -- see
   BASELINE_OFFER_MINOR. A few paise is a few paise a week of allowance, and a
   goal_changes row for it every month buries the rows that matter. A change left
   alone is not lost: the money still leaves the bank, and the goal absorbs the
   difference in what it lands on.

   The rupees go to the database as the string the user typed, validated here to at
   most two decimals, and become paise there as numeric -- the conversion lives in one
   place and never goes through float multiplication [invariant 1]. */

// A change at or above this offers to move the allowance by default (₹100.00).
export const BASELINE_OFFER_MINOR = 10_000;

export type PlannedSibling = {
  id: string; name: string; amount_minor: number | string; expected_on: string;
};

// Later, still-pending rows that are "the same bill" and on the same amount.
export async function fetchPlannedSiblings(id: string): Promise<PlannedSibling[]> {
  const { data, error } = await supabase.rpc("planned_siblings", { p_id: id });
  if (error) throw error;
  return (data ?? []) as PlannedSibling[];
}

// Round half away from zero, as Postgres round(numeric) does. Math.round sends an exact
// negative half toward +infinity, which would leave the preview a paisa from the figure
// the database then writes.
function roundHalfAway(x: number): number {
  return x < 0 ? -Math.round(-x) : Math.round(x);
}

// Read-only: what the baseline WOULD become if these rows moved from their current
// amounts to `newMinor`. Only rows inside the horizon count -- money past target_date
// was never in the baseline -- and the arithmetic is the same
// `old - round(delta * 7 / remaining_days)` the database applies. With no days left to
// spread it over there is nothing to move, and the toggle is not offered.
export async function previewAmountChange(
  rows: { amount_minor: number | string; expected_on: string }[], newMinor: number,
): Promise<{ deltaInHorizonMinor: number; oldBaseline: number; newBaseline: number }> {
  const goal = await fetchPrimaryGoal();
  let delta = 0;
  for (const r of rows) {
    if (r.expected_on <= goal.target_date) delta += newMinor - num(r.amount_minor);
  }
  const oldBaseline = goal.baseline_weekly_minor;
  const remaining = remainingDaysNow(goal);
  if (delta === 0 || remaining < 1) {
    return { deltaInHorizonMinor: 0, oldBaseline, newBaseline: oldBaseline };
  }
  return {
    deltaInHorizonMinor: delta, oldBaseline,
    newBaseline: oldBaseline - roundHalfAway((delta * 7) / remaining),
  };
}

// What the weekly baseline is actually holding for a pending row: its amount less every
// in-horizon change that was logged without moving the baseline. Removing a row, or
// moving it out of the horizon, frees THIS, not the edited figure [0036].
async function plannedBaselineHeld(id: string): Promise<number> {
  const { data, error } = await supabase.rpc("planned_baseline_held", { p_id: id });
  if (error) throw error;
  return num(data as number);
}

export type AmountChange = {
  oldMinor: number; newMinor: number; rowsChanged: number;
  deltaInHorizonMinor: number; baselineMoved: boolean;
  oldBaseline: number; newBaseline: number; transactionId: string | null;
};

export async function changePlannedAmount(input: {
  id: string;
  /** What the user typed: digits, optionally with up to two decimals. */
  rupees: string;
  /** An ISO instant WITH an offset. When given, the row is posted at this instant. */
  postAt?: string;
  moveBaseline: boolean;
  following: boolean;
  /** Posted as someone else's payment: your share, the bank untouched [0037]. */
  onSplitwise?: boolean;
}): Promise<AmountChange> {
  const rupees = input.rupees.trim();
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(rupees) || Number(rupees) <= 0) {
    throw new Error("Enter rupees and paise, like 1460.34");
  }
  const { data, error } = await supabase.rpc("change_planned_amount", {
    p_id: input.id, p_rupees: rupees,
    p_post_at: input.postAt ?? null,
    p_move_baseline: input.moveBaseline, p_following: input.following,
    p_on_splitwise: input.onSplitwise ?? false,
  });
  if (error) throw new Error(error.message);
  const r = (Array.isArray(data) ? data[0] : data) as Record<string, unknown>;
  return {
    oldMinor: num(r.old_minor as number), newMinor: num(r.new_minor as number),
    rowsChanged: Number(r.rows_changed),
    deltaInHorizonMinor: num(r.delta_in_horizon_minor as number),
    baselineMoved: Boolean(r.baseline_moved),
    oldBaseline: num(r.old_baseline_minor as number),
    newBaseline: num(r.new_baseline_minor as number),
    transactionId: (r.transaction_id as string | null) ?? null,
  };
}

/* Rescheduling one.
   ──────────────────────────────────────────────────────────────────────────
   Nothing could move a scheduled one-off's date without deleting and re-adding it.
   Rescheduling does not touch the baseline BY ITSELF: the money was already counted
   as committed the moment the row was created. It only moves the baseline in the one
   case that changes what is actually committed -- the date crossing the goal's
   horizon, in either direction. Getting this wrong the first time -- treating a
   correction to a wrongly-posted row as a cancellation -- is exactly what prompted
   this function to exist. Posting is above, with the amount [0036]. */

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
  // Leaving the horizon frees what the baseline holds [0036]; entering it commits the
  // current amount, because the baseline held nothing for it while it was outside.
  let change = 0;
  if (wasWithin && !nowWithin) change = -(await plannedBaselineHeld(id));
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
  pay_rule: "last_working_day" | null;
  expected_time: string | null;
  nextUnreceivedOn: string | null;
  remainingCount: number;
  remainingMinor: number;
};

export async function fetchIncomeRules(): Promise<IncomeRule[]> {
  const goal = await fetchPrimaryGoal();
  const { data: rules, error: rErr } = await supabase.from("recurring_rules")
    .select("id,name,amount_minor,cadence,next_due,until,pay_rule,expected_time")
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
    // `step` is where the flat cadence has got to; `occ` is the day the money lands,
    // which differs only on a last_working_day rule [0035]. Stepping goes on the flat
    // date and the mapping is applied after, as balance_on does, so 31 Aug -> 30 Sep
    // -> 30 Oct maps to Sep 30, Oct 30 (the 31st is a Saturday) and Nov 30.
    let step = r.next_due;
    let nextUnreceivedOn: string | null = null;
    let remainingCount = 0;
    for (;;) {
      const occ = r.pay_rule === "last_working_day" ? lastWorkingDay(step) : step;
      if (occ > horizonEnd || (r.until && occ > r.until)) break;
      if (!receivedMonths.has(occ.slice(0, 7))) {
        remainingCount++;
        if (nextUnreceivedOn === null) nextUnreceivedOn = occ;
      }
      if (r.cadence === "monthly") step = addMonths(step, 1);
      else if (r.cadence === "weekly") step = addDays(step, 7);
      else if (r.cadence === "yearly") step = addMonths(step, 12);
      else break;
    }
    return {
      id: r.id, name: r.name, amount_minor: r.amount_minor, cadence: r.cadence,
      next_due: r.next_due, until: r.until,
      pay_rule: r.pay_rule, expected_time: r.expected_time,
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

/* What the bank holds on a date you name [0031].
   ──────────────────────────────────────────────────────────────────────────
   An RPC rather than a view, because the answer takes an argument. Three of the four
   inputs are tables the client cannot read -- recurring_rules and planned_transactions
   are deliberately server-side -- so the arithmetic has to happen where they live.

   The guessed part and the known parts come back separately on purpose: the daily
   average is a mean over completed days and a month with a wedding in it is not that
   mean, while the committed and income halves are exact. A single figure would hide
   which is which. */
export type Forecast = {
  asked_for: string;
  days_ahead: number;
  bank_now_minor: number | string;
  avg_daily_minor: number | string;
  discretionary_minor: number | string;
  committed_minor: number | string;
  committed_count: number;
  income_minor: number | string;
  income_count: number;
  projected_minor: number | string;
};

export async function fetchBalanceOn(onDate: string): Promise<Forecast | null> {
  const { data, error } = await supabase.rpc("balance_on", { as_of: onDate });
  if (error) throw error;
  const rows = (data ?? []) as Forecast[];
  return rows[0] ?? null;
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
