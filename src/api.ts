import { supabase } from "./supabase";
import { num, istDate, addDays, addMonths, lastWorkingDay } from "./money";

// Shapes mirror the views exactly. Nothing here recomputes the usual week or what is
// left of it -- both live in SQL, and duplicating them in the client would create a
// second place for them to be wrong.

// One row, mirroring v_spend_forecast [0043]. The usual week is a weighted average of
// complete weeks since starts_on -- each older week counts `decay` times the one after
// it -- or, after "Start fresh", the figure carried across until a full week has passed.
export type SpendForecast = {
  // Null only before any week has completed and nothing was carried.
  weekly_minor: number | string | null;
  weeks_used: number;
  uses_carry: boolean;
  decay: number | string;
  starts_on: string;
  week_start: string;
  today: string;
  spent_this_week_minor: number | string;
  // weekly − spent, done once in the view. Negative past a usual week; never clamped.
  left_this_week_minor: number | string | null;
  // Today included, so on Sunday it is 1.
  days_left_in_week: number;
};

// One row per IST week from starts_on to this week, quiet weeks included [0043].
export type SpendWeek = {
  week_start: string;
  week_end: string;
  spend_minor: number | string;
  is_complete: boolean;
};

// One row per account, from v_account_balance [0043]. The spending account is the bank
// Expense; the savings account only ever receives.
export type AccountBalance = {
  account_id: string;
  name: string;
  role: "spending" | "savings";
  balance_minor: number | string;
};

// What falls due between tomorrow and Sunday: balance_on(Sunday)'s committed and
// income lines, read as this week's bills and money in.
export type WeekAhead = {
  bills_minor: number;
  bills_count: number;
  income_minor: number;
  income_count: number;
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
   Droplet derives at write time rather than trusting the screen [0025] -- a stale tab
   left open across a correction once put an older figure back on top of the corrected one --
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

   It names the account [0043]. It used to take none and throw if the view returned more
   than one row, which is what it does now that Savings exists; each card in the wallet
   checks its own. */
export async function saveReconciliation(accountId: string, rupees: number): Promise<number> {
  if (!Number.isFinite(rupees)) throw new Error("Not a number");
  const actual = Math.round(rupees * 100);
  if (!Number.isSafeInteger(actual)) throw new Error("Out of range");

  const rows = await fetchReconciliation();
  const row = rows.find((r) => r.account_id === accountId);
  if (!row) throw new Error("That account isn't there any more.");
  const derived = num(row.derived_minor);

  const { error } = await supabase.from("balance_reconciliations").insert({
    account_id: row.account_id,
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

/* Moving a row to another day [0049]. The database keeps the time of day, caps a row moved
   to today at now, and refuses a future date, a date at or before the account's opening
   balance, a transfer leg and a row a recurring rule posted. Its week follows the date:
   every week is computed from occurred_at, so nothing else needs telling. `date` is the
   IST calendar day, YYYY-MM-DD. */
export async function changeTransactionDate(id: string, date: string): Promise<void> {
  const { error } = await supabase.rpc("change_transaction_date", { p_id: id, p_date: date });
  if (error) {
    const m = error.message;
    throw new Error(m ? m.charAt(0).toUpperCase() + m.slice(1) + "." : "Could not change the date.");
  }
}

/* Make a logged expense a one-off, or an ordinary expense again [0050]. On writes the
   planned row and links the payment; off unlinks it and removes that planned row. The
   payment itself, its amount, date and share, never change. */
export async function setOneOff(id: string, on: boolean): Promise<void> {
  const { error } = await supabase.rpc("set_one_off", { p_txn: id, p_on: on });
  if (error) throw new Error(error.message || "Could not change it.");
}

export async function deleteTransaction(id: string): Promise<void> {
  const { error } = await supabase.from("transactions").delete().eq("id", id);
  if (error) {
    // 23503: a refund still points at this purchase (refund_of). Say so, not the constraint.
    if (error.code === "23503") {
      throw new Error("A refund is linked to this entry. Delete the refund first, then this one.");
    }
    throw new Error(error.message);
  }
}

/* Deleting the payment of a scheduled item [0038].
   ──────────────────────────────────────────────────────────────────────────
   A one-off is two records -- the planned row and the payment -- and "Delete this
   entry" used to remove only one of them, leaving the row marked posted with nothing
   linked. Deleting a payment is one of two decisions: cancel the commitment (the row
   goes) or keep it scheduled (back on the pending list, still due, still in "What will
   I have on…"). The baseline half of [0038] went with the goal. */
export type PaymentCommitment = {
  id: string; name: string; expected_on: string;
  isPot: boolean;
  /** Payments linked to it, this one included. */
  payments: number;
  /** Whether it can say "on Splitwise" when it is posted again [0037]. */
  splitwisePayable: boolean;
};

export async function fetchPaymentCommitment(plannedId: string): Promise<PaymentCommitment | null> {
  const { data: p, error } = await supabase.from("planned_transactions")
    .select("id,name,expected_on,is_pot,splitwise_payable").eq("id", plannedId).maybeSingle();
  if (error) throw error;
  if (!p) return null;
  const { count, error: cErr } = await supabase.from("transactions")
    .select("id", { count: "exact", head: true }).eq("planned_transaction_id", plannedId);
  if (cErr) throw cErr;
  return {
    id: p.id, name: p.name, expected_on: p.expected_on, isPot: p.is_pot,
    payments: count ?? 0, splitwisePayable: p.splitwise_payable,
  };
}

export type PaymentDeleted = {
  kind: "cancelled" | "rescheduled" | "draw" | "payment";
  name: string;
};

export async function deleteCommittedPayment(txnId: string, cancel: boolean):
  Promise<PaymentDeleted> {
  const { data, error } = await supabase.rpc("delete_committed_payment",
    { p_txn: txnId, p_cancel: cancel });
  if (error) throw new Error(error.message);
  const r = (Array.isArray(data) ? data[0] : data) as Record<string, unknown>;
  return { kind: r.kind as PaymentDeleted["kind"], name: String(r.planned_name ?? "") };
}

/* Manual commitments: adding one, and cancelling one.
   ──────────────────────────────────────────────────────────────────────────
   Committed status comes from the link columns [invariant 2], not category, so "add a
   committed expense" means writing a `planned_transactions` row and linking the payment
   to it. That is what keeps a one-off out of the usual week: v_txn_feed.counts_spend is
   false for any row carrying a link.

   Cancelling reuses `until` [0011] rather than deleting: a rule with history keeps that
   history, and next_due is left alone so the row still says what the commitment was.
   Only an unposted one-off, which nothing has referenced yet, is removed outright.      */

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
     about what a Splitwise posting means: a shared rental bill and the dinner pot. */
  splitwise_payable: boolean;
  /* The series this row was written by, if it repeats [0045]. Null for a true one-off. */
  series_id: string | null;
  planned_series: { step_days: number | null; month_end: boolean; active: boolean } | null;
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
// ceiling that is drawn down in parts: posting one would charge the whole ceiling on
// top of what has already been paid out of it.
export async function fetchPendingCommitments(): Promise<PlannedCommitment[]> {
  const { data, error } = await supabase.from("planned_transactions")
    .select("id,name,amount_minor,expected_on,posted,splitwise_payable,series_id,planned_series(step_days,month_end,active)")
    .eq("direction", "debit").eq("posted", false).eq("is_pot", false)
    .order("expected_on");
  if (error) throw error;
  // A many-to-one embed arrives as an object; the untyped client calls it an array.
  return (data ?? []).map((r) => ({
    ...r,
    planned_series: (Array.isArray(r.planned_series) ? r.planned_series[0] : r.planned_series) ?? null,
  })) as PlannedCommitment[];
}

/* A pot: one committed row paid in instalments rather than posted whole [0027].
   ──────────────────────────────────────────────────────────────────────────
   The dinner plan is the case it was built for. Drawing on it must not count as
   ordinary spending, or a recharge lands whole in one week's usual figure -- which is
   exactly what a committed row avoids, and why each payment carries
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

/* The account money is spent from [0043]. There is exactly one active one -- a unique
   index says so -- and every write the app makes from a form lands there. It used to be
   `select id from accounts limit 1`, which with a second account would have filed a
   one-off or a stipend in whichever account Postgres returned first. */
async function spendingAccountId(): Promise<string> {
  const { data, error } = await supabase.from("accounts")
    .select("id").eq("role", "spending").eq("is_active", true).single();
  if (error) throw error;
  return data.id;
}

/* `affectsBalance` false is a one-off that went on Splitwise rather than through your
   account -- a flight a friend booked, your share of it owed rather than paid. It is
   committed either way, because what makes it committed is the link column and what
   makes it a one-off is the decision, neither of which is about whose card it was
   [invariant 2]. The bank does not move; the position does [0030]. */
export async function addCommittedExpense(input: {
  name: string; categoryName: string; amountMinor: number;
  expectedOn: string; postNow: boolean; occurredAt?: string; affectsBalance?: boolean;
  /* Your part of a bill you paid in full. Defaults to the whole amount.

     `amount_minor` is what left the account and is what the bank falls by;
     `my_share_minor` is what was actually spent [invariant 5]. A 3,000 dinner you
     covered with 1,000 of it yours drops the balance 3,000, raises what you are owed
     by 2,000, and commits 1,000. */
  myShareMinor?: number;
}): Promise<void> {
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
  // One call, one transaction [0046]: the planned row and, if paid now, its payment. They
  // used to be two inserts, and a failure between them left a commitment marked posted
  // with nothing paying it. The commitment is your share, not the bill (myShareMinor above);
  // scheduled for later it waits on the pending list in Commitments [0034].
  const { error } = await supabase.rpc("add_committed_expense", {
    p_name: input.name,
    p_category: input.categoryName,
    p_amount_minor: input.amountMinor,
    p_expected_on: input.expectedOn,
    p_post_now: input.postNow,
    p_occurred_at: input.occurredAt ?? null,
    p_affects_balance: input.affectsBalance ?? true,
    p_share_minor: shareMinor,
  });
  if (error) throw new Error(error.message);
}

// next_due is left alone -- the row still records what the commitment was. Only
// `until` moves, one day before what would have been its next charge.
export async function cancelRecurringRule(ruleId: string): Promise<void> {
  const { data: rule, error: rErr } = await supabase.from("recurring_rules")
    .select("id,next_due").eq("id", ruleId).single();
  if (rErr) throw rErr;
  const { error: uErr } = await supabase.from("recurring_rules")
    .update({ until: addDays(rule.next_due, -1) }).eq("id", ruleId);
  if (uErr) throw uErr;
}

/* Ends a repeating scheduled item [0045]: no more are written, and the upcoming ones
   go. One that is already overdue stays on the list, because it is still owed. */
export async function stopPlannedSeries(seriesId: string): Promise<number> {
  const { data, error } = await supabase.rpc("stop_planned_series", { p_id: seriesId });
  if (error) throw new Error(error.message);
  return Number(data ?? 0);
}

export async function deletePendingCommitment(id: string): Promise<void> {
  const { data: p, error: fErr } = await supabase.from("planned_transactions")
    .select("id,posted").eq("id", id).single();
  if (fErr) throw fErr;
  if (p.posted) {
    throw new Error("Already posted — correct or delete the transaction itself instead.");
  }
  const { error: dErr } = await supabase.from("planned_transactions").delete().eq("id", id);
  if (dErr) throw dErr;
}

/* Redeciding a scheduled one-off's amount, and posting it [0036].
   ──────────────────────────────────────────────────────────────────────────
   The amount on a planned row is a forecast -- tax moves it, a bill is revised -- and
   posting goes through change_planned_amount, which does the log row, the new amount
   and the transaction in one transaction. EVERY change is logged. It still takes a
   move-the-baseline flag; with the goal gone it is always false.

   The rupees go to the database as the string the user typed, validated here to at
   most two decimals, and become paise there as numeric [invariant 1]. */

export type PlannedSibling = {
  id: string; name: string; amount_minor: number | string; expected_on: string;
};

// Later, still-pending rows that are "the same bill" and on the same amount.
export async function fetchPlannedSiblings(id: string): Promise<PlannedSibling[]> {
  const { data, error } = await supabase.rpc("planned_siblings", { p_id: id });
  if (error) throw error;
  return (data ?? []) as PlannedSibling[];
}

export type AmountChange = {
  oldMinor: number; newMinor: number; rowsChanged: number; transactionId: string | null;
};

export async function changePlannedAmount(input: {
  id: string;
  /** What the user typed: digits, optionally with up to two decimals. */
  rupees: string;
  /** An ISO instant WITH an offset. When given, the row is posted at this instant. */
  postAt?: string;
  following: boolean;
  /** Posted as someone else's payment: your share, the bank untouched [0037]. */
  onSplitwise?: boolean;
}): Promise<AmountChange> {
  const rupees = input.rupees.trim();
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(rupees) || Number(rupees) <= 0) {
    throw new Error("Enter rupees and paise, like 1250.50");
  }
  const { data, error } = await supabase.rpc("change_planned_amount", {
    p_id: input.id, p_rupees: rupees,
    p_post_at: input.postAt ?? null,
    p_move_baseline: false, p_following: input.following,
    p_on_splitwise: input.onSplitwise ?? false,
  });
  if (error) throw new Error(error.message);
  const r = (Array.isArray(data) ? data[0] : data) as Record<string, unknown>;
  return {
    oldMinor: num(r.old_minor as number), newMinor: num(r.new_minor as number),
    rowsChanged: Number(r.rows_changed),
    transactionId: (r.transaction_id as string | null) ?? null,
  };
}

// Moving a scheduled one-off's date. The money is still owed, so it stays in "What will
// I have on…" -- on its new date.
export async function reschedulePendingCommitment(id: string, newExpectedOn: string):
  Promise<void> {
  const { data: p, error: fErr } = await supabase.from("planned_transactions")
    .select("id,posted").eq("id", id).single();
  if (fErr) throw fErr;
  if (p.posted) throw new Error("Already posted — it can't be rescheduled.");
  const { error: uErr } = await supabase.from("planned_transactions")
    .update({ expected_on: newExpectedOn }).eq("id", id);
  if (uErr) throw uErr;
}

/* Income: the same self-serve control as commitments, mirrored.
   ──────────────────────────────────────────────────────────────────────────
   balance_on's rec_in excludes a recurring credit's occurrence only if a transaction
   links to it via recurring_rule_id [income-link-fix] -- "Money in" never sets that
   link, so a stipend logged there would still be counted as coming after it had
   arrived. This is the write path that sets it.

   next_due on a CREDIT rule never advances -- post_due_commitments only
   auto-posts debits [0003] -- so it always shows the rule's original first
   occurrence, not "the next one that hasn't arrived". Working that out means
   walking every occurrence from next_due to the rule's end and checking which
   months already have a linked credit. */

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
  // Each rule is counted to its own `until`. One with none is counted a year ahead, so
  // an open-ended rule still shows a next date without the loop running forever.
  const yearOut = addMonths(istDate(new Date().toISOString()), 12);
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
    const horizonEnd = r.until && r.until < yearOut ? r.until : yearOut;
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
  const [acct, { data: cat, error: cErr }] = await Promise.all([
    spendingAccountId(),
    supabase.from("categories").select("id").eq("name", "Misc").single(),
  ]);
  if (cErr) throw cErr;

  const { error } = await supabase.from("transactions").insert({
    occurred_at: input.occurredAt, amount_minor: input.amountMinor,
    my_share_minor: input.amountMinor, direction: "credit",
    account_id: acct, category_id: cat.id, source: "app",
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

// balance_path [0044]: the bank's projected balance on every day from today to the date,
// each one balance_on's own answer, so the graph and the figure can never disagree.
export type PathPoint = { on_date: string; projected_minor: number | string };

export async function fetchBalancePath(onDate: string): Promise<PathPoint[]> {
  const { data, error } = await supabase.rpc("balance_path", { as_of: onDate });
  if (error) throw error;
  return assertMoney((data ?? []) as PathPoint[], ["projected_minor"], "balance_path");
}

export async function fetchForecast(): Promise<SpendForecast | null> {
  const { data, error } = await supabase.from("v_spend_forecast").select("*");
  if (error) throw error;
  const rows = assertMoney((data ?? []) as SpendForecast[],
    ["spent_this_week_minor"], "v_spend_forecast");
  return rows[0] ?? null;
}

export async function fetchSpendWeeks(): Promise<SpendWeek[]> {
  const { data, error } = await supabase.from("v_spend_week").select("*").order("week_start");
  if (error) throw error;
  return assertMoney((data ?? []) as SpendWeek[], ["spend_minor"], "v_spend_week");
}

export async function fetchAccounts(): Promise<AccountBalance[]> {
  const { data, error } = await supabase.from("v_account_balance")
    .select("account_id,name,role,balance_minor");
  if (error) throw error;
  return assertMoney((data ?? []) as AccountBalance[], ["balance_minor"], "v_account_balance");
}

// When tracking began: the IST date of the spending account's opening balance. Totals
// "since you started" run from here, now that there is no goal start to run from.
export async function fetchTrackingStart(): Promise<string> {
  const { data, error } = await supabase.from("accounts")
    .select("opening_balance_as_of").eq("role", "spending").eq("is_active", true).single();
  if (error) throw error;
  return istDate(data.opening_balance_as_of);
}

// This week's bills and money in: balance_on(Sunday) counts both from tomorrow, which on
// Sunday itself is nothing, and that is the right answer for a week that has ended.
export async function fetchWeekAhead(sunday: string): Promise<WeekAhead | null> {
  const f = await fetchBalanceOn(sunday);
  if (!f) return null;
  return {
    bills_minor: num(f.committed_minor), bills_count: f.committed_count,
    income_minor: num(f.income_minor), income_count: f.income_count,
  };
}

/* The savings account [0043]. Money reaches it two ways, both RPCs that take the rupees
   as typed and parse them in numeric, where a third decimal is refused rather than
   rounded away [invariant 1]. A transfer is two legs in one transaction, so the bank never
   falls without Savings rising. */
export async function transferToSavings(rupees: string, at?: string): Promise<void> {
  const { error } = await supabase.rpc("transfer_to_savings",
    { p_rupees: rupees.trim(), ...(at ? { p_at: at } : {}) });
  if (error) throw new Error(error.message);
}

export async function savingsMoneyIn(rupees: string, note: string | null, at?: string):
  Promise<void> {
  const { error } = await supabase.rpc("savings_money_in",
    { p_rupees: rupees.trim(), p_note: note, ...(at ? { p_at: at } : {}) });
  if (error) throw new Error(error.message);
}

// A move to a new city: the usual week starts counting again from this Monday, carrying
// today's figure until a full week has been lived [0043]. Returns the carried figure.
export async function startFreshForecast(): Promise<number> {
  const { data, error } = await supabase.rpc("start_fresh_forecast");
  if (error) throw new Error(error.message);
  return num(data as number);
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
