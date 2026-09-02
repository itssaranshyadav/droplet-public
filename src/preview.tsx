// Dev-only harness. Renders the authenticated screens against fixed data so the
// UI can be screenshotted and audited without a session or a password.
//
// Not shipped: Vite's build input is index.html only, so preview.html never
// reaches dist/. Verify with `grep -r preview dist/` after a build.
//
//   /preview.html?tab=today|insights|plan
//                &data=sparse|full|late
//                &state=final|over|empty|truncated|swgap|bankgap|unchecked
//                &grain=week|month     (Insights sub-tab)
//                &sheet=add|settle
//
//   sparse  day 3 of the horizon -- no closed weeks, so no pace, no path, and
//           avg_daily_spend is still null. Today's real shape.
//   full    week 5. Closed weeks exist, one of them over, and a refund nets.
//   late    week 12, generated deterministically. The only fixture with enough
//           history for the month comparison and the movers module, and the
//           only one that exercises the path chart at more than four points.
//
// EVERY FIGURE IS DERIVED FROM THE LEDGER BELOW, not typed in beside it. The
// builders at the top of this file transcribe v_goal_drift, v_goal_state and
// v_goal_projection, so the harness cannot show a story the database would not
// produce -- which is the failure mode a hand-written fixture invites, and the
// reason the previous version needed four paragraphs of arithmetic in comments.

import { StrictMode, useState } from "react";
import { createRoot } from "react-dom/client";
import { addDays, daysInclusive, istDate, mondayOf, monthName, weekday } from "./money";
import type {
  DriftRow, GoalProjection, GoalState, MonthRow, NetWorth, Reconciliation,
  SplitwisePosition, Txn,
} from "./api";
import { Card, SectionHead, TabIcon, type TabId } from "./Bits";
import TodayTab from "./TodayTab";
import InsightsTab from "./InsightsTab";
import PlanTab from "./PlanTab";
import TxnSheet from "./TxnSheet";
import AddSheet, { SettleSheet } from "./AddSheet";
import "./styles.css";

const START = "2026-08-25";
const TARGET = "2026-12-19";
const BASELINE = 442871;          // paise per week, post goal-change
const TARGET_MINOR = 14000000;

const p = new URLSearchParams(location.search);
const data = p.get("data") ?? "sparse";
const state = p.get("state");

/* ── ledger ─────────────────────────────────────────────────────────────── */

// Mirrors v_txn_feed, flags included: is_discretionary is the link columns
// [invariant 2], counts_spend adds the refund-parent check [FIX-9].
let seq = 0;
function tx(dateTime: string, rupees: number, cat: string, extra: Partial<Txn> = {}): Txn {
  const row: Txn = {
    id: "t" + ++seq,
    occurred_at: dateTime,
    amount_minor: Math.round(rupees * 100),
    my_share_minor: Math.round(rupees * 100),
    direction: "debit",
    note: null,
    source: "shortcut",
    is_transfer: false,
    recurring_rule_id: null,
    planned_transaction_id: null,
    refund_of: null,
    category_name: cat,
    is_discretionary: true,
    counts_spend: true,
    affects_balance: true,
    settles_split: false,
    ...extra,
  };
  row.is_discretionary =
    row.recurring_rule_id === null && row.planned_transaction_id === null && !row.is_transfer;
  row.counts_spend = row.is_discretionary
    && (row.direction === "debit" || row.refund_of !== null);
  return row;
}

const SPARSE: Txn[] = [
  tx("2026-08-27T21:18:00+05:30", 143.00, "Food"),
  tx("2026-08-27T20:48:00+05:30", 75.00, "Commute"),
  tx("2026-08-27T12:31:00+05:30", 60.00, "Commute"),
  tx("2026-08-26T12:00:00+05:30", 160.00, "Travel", { source: "manual", note: "backfill" }),
  tx("2026-08-26T12:00:00+05:30", 417.90, "Food", { source: "manual", note: "backfill" }),
  tx("2026-08-26T12:00:00+05:30", 252.00, "Groceries", { source: "manual", note: "backfill" }),
  tx("2026-08-26T12:00:00+05:30", 150.00, "Travel", { source: "manual", note: "backfill" }),
  tx("2026-08-25T12:00:00+05:30", 60.00, "Commute", { source: "manual", note: "backfill" }),
  tx("2026-08-25T12:00:00+05:30", 30.00, "Food", { source: "manual", note: "backfill" }),
  tx("2026-08-25T12:00:00+05:30", 100.00, "Commute", { source: "manual", note: "backfill" }),
];

// Week 5. Four closed weeks, the fourth over its baseline; a refund of a
// discretionary parent that must net; a settlement credit that must not; and
// three committed rows that must stay out of the allowance entirely.
const FULL: Txn[] = [
  tx("2026-09-24T07:40:00+05:30", 417.90, "Food", { note: "Dosa" }),
  tx("2026-09-23T13:30:00+05:30", 240.00, "Food",
     { note: "Lunch", my_share_minor: 20000 }),
  tx("2026-09-23T11:20:00+05:30", 984.50, "Groceries"),
  tx("2026-09-23T09:15:00+05:30", 60.00, "Commute"),
  tx("2026-09-21T20:40:00+05:30", 350.00, "Food", { note: "Dinner out" }),
  tx("2026-09-21T18:05:00+05:30", 200.00, "Travel", { note: "Airport cab" }),
  tx("2026-09-21T12:10:00+05:30", 60.00, "Groceries",
     { direction: "credit", refund_of: "t4", source: "manual", note: "Refund · milk" }),
  tx("2026-09-21T08:00:00+05:30", 60.00, "Commute"),
  // Someone else paid. Amount IS the share; nothing left the account [0012]. Must
  // reduce the allowance and leave the balance alone.
  tx("2026-09-20T20:15:00+05:30", 620.00, "Food",
     { source: "app", note: "Dinner, Rohan paid", affects_balance: false }),
  // Settling that up. Bank moves, allowance must NOT -- it was charged when eaten.
  tx("2026-09-19T11:00:00+05:30", 620.00, "Misc",
     { source: "app", my_share_minor: 0, note: "Paid Rohan back" }),
  // A settlement credit: no refund_of, so it must NOT reduce any total.
  tx("2026-09-18T18:20:00+05:30", 800.00, "Misc",
     { direction: "credit", source: "manual", note: "Splitwise settle", settles_split: true }),
  tx("2026-09-17T19:30:00+05:30", 1491.40, "Shopping", { note: "Headphones" }),
  tx("2026-09-16T13:05:00+05:30", 620.00, "Food"),
  tx("2026-09-15T09:15:00+05:30", 120.00, "Commute"),
  tx("2026-09-14T20:10:00+05:30", 3319.60, "Travel", { note: "Weekend trip" }),
  tx("2026-09-11T13:00:00+05:30", 880.00, "Food"),
  tx("2026-09-10T11:00:00+05:30", 499.00, "Subscriptions",
     { source: "autopost", recurring_rule_id: "r-subs" }),
  tx("2026-09-09T18:40:00+05:30", 1204.00, "Groceries"),
  tx("2026-09-08T09:20:00+05:30", 400.00, "Commute"),
  tx("2026-09-07T13:30:00+05:30", 500.00, "Health", { note: "Pharmacy" }),
  tx("2026-09-05T21:00:00+05:30", 8500.00, "Dinner",
     { source: "autopost", planned_transaction_id: "p-dinner" }),
  tx("2026-09-04T12:00:00+05:30", 1620.00, "Food"),
  tx("2026-09-03T09:00:00+05:30", 900.00, "Misc"),
  tx("2026-09-02T19:00:00+05:30", 1000.00, "Food"),
  tx("2026-09-01T00:05:00+05:30", 16000.00, "Rent",
     { source: "autopost", recurring_rule_id: "r-rent" }),
  tx("2026-09-01T12:00:00+05:30", 700.00, "Commute"),
  tx("2026-08-31T18:00:00+05:30", 520.00, "Food"),
  tx("2026-08-29T14:00:00+05:30", 980.00, "Groceries"),
  tx("2026-08-28T10:00:00+05:30", 1214.50, "Travel"),
  tx("2026-08-27T21:18:00+05:30", 143.00, "Food"),
  tx("2026-08-26T12:00:00+05:30", 417.90, "Food"),
  tx("2026-08-25T12:00:00+05:30", 460.00, "Commute"),
];

// Deterministic generator. Math.random would make every screenshot a different
// picture and every visual diff meaningless.
function lcg(seed: number) {
  let s = seed >>> 0;
  return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296);
}

function generate(from: string, to: string): Txn[] {
  const rand = lcg(20260825);
  const menu: [string, number, number][] = [
    ["Food", 120, 900], ["Commute", 40, 180], ["Groceries", 300, 1400],
    ["Travel", 150, 2200], ["Shopping", 400, 2600], ["Misc", 80, 700],
    ["Health", 200, 900],
  ];
  const out: Txn[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) {
    const n = rand() < 0.14 ? 0 : rand() < 0.55 ? 1 : rand() < 0.9 ? 2 : 3;
    for (let i = 0; i < n; i++) {
      const [cat, lo, hi] = menu[Math.floor(rand() * menu.length)];
      const hour = 8 + Math.floor(rand() * 13);
      out.push(tx(`${d}T${String(hour).padStart(2, "0")}:${rand() < 0.5 ? "15" : "40"}:00+05:30`,
                  Math.round((lo + rand() * (hi - lo)) * 100) / 100, cat));
    }
    // Committed rows on their due dates, so they land in the ledger the way the
    // auto-poster puts them there.
    if (d.endsWith("-01")) {
      out.push(tx(`${d}T00:05:00+05:30`, 16000, "Rent",
                  { source: "autopost", recurring_rule_id: "r-rent" }));
    }
    if (d.endsWith("-05")) {
      out.push(tx(`${d}T21:00:00+05:30`, 8500, "Dinner",
                  { source: "autopost", planned_transaction_id: "p-dinner" }));
    }
    if (d.endsWith("-10")) {
      out.push(tx(`${d}T11:00:00+05:30`, 499, "Subscriptions",
                  { source: "autopost", recurring_rule_id: "r-subs" }));
    }
  }
  return out.sort((a, b) => (a.occurred_at < b.occurred_at ? 1 : -1));
}

const TODAY = data === "late" ? "2026-11-10" : data === "full" ? "2026-09-24" : "2026-08-27";
const BASE_LEDGER: Txn[] =
  state === "empty" ? []
  : data === "late" ? generate(START, TODAY)
  : data === "full" ? FULL
  : SPARSE;

// state=over adds a real transaction rather than overriding spent_this_week on
// the goal row. Overriding the field left the dial reading from the ledger and
// the week bar reading from the override, so the two disagreed on the same
// screen -- which is precisely the class of bug this harness exists to catch.
const LEDGER: Txn[] = state === "over"
  ? [tx(`${TODAY}T19:30:00+05:30`, 4200, "Shopping", { note: "Jacket" }), ...BASE_LEDGER]
  : BASE_LEDGER;

/* ── builders ───────────────────────────────────────────────────────────────
   Transcriptions of the views, kept here rather than in src/ because nothing
   that ships is allowed to recompute the allowance identity. The point of
   deriving them is that a fixture cannot contradict its own ledger.          */

const signed = (t: Txn) =>
  t.direction === "debit" ? Number(t.my_share_minor) : -Number(t.my_share_minor);

const counts = (t: Txn) => {
  if (!t.counts_spend) return false;
  const d = istDate(t.occurred_at);
  return d >= START && d <= TARGET;              // [FIX-8] horizon clip
};

function weekStarts(): string[] {
  const out: string[] = [];
  for (let w = mondayOf(START); w <= mondayOf(TARGET); w = addDays(w, 7)) out.push(w);
  return out;
}

function buildDrift(txns: Txn[], today: string): DriftRow[] {
  const byWeek = new Map<string, { minor: number; n: number }>();
  for (const t of txns) {
    if (!counts(t)) continue;
    const w = mondayOf(istDate(t.occurred_at));
    const cur = byWeek.get(w) ?? { minor: 0, n: 0 };
    cur.minor += signed(t);
    cur.n += 1;
    byWeek.set(w, cur);
  }
  let cum = 0;
  return weekStarts().map((w) => {
    const effFrom = w > START ? w : START;
    const effTo = addDays(w, 6) < TARGET ? addDays(w, 6) : TARGET;
    const days = daysInclusive(effFrom, effTo);
    const base = Math.round((BASELINE * days) / 7);
    const hit = byWeek.get(w) ?? { minor: 0, n: 0 };
    // [FIX-10] a week counts toward drift only once it has fully elapsed.
    const isElapsed = addDays(w, 6) < today;
    if (isElapsed) cum += hit.minor - base;
    return {
      week_start: w,
      spend_minor: hit.minor,
      txn_count: hit.n,
      is_elapsed: isElapsed,
      days_in_week: days,
      prorated_baseline_minor: base,
      week_delta_minor: hit.minor - base,
      cumulative_drift_minor: cum,
    };
  });
}

function buildGoal(txns: Txn[], drift: DriftRow[], today: string): GoalState {
  const week = mondayOf(today);
  const effFrom = week > START ? week : START;
  const effTo = addDays(week, 6) < TARGET ? addDays(week, 6) : TARGET;
  const daysInWeek = daysInclusive(effFrom, effTo);
  const remainingDays = daysInclusive(effFrom, TARGET);
  const elapsed = drift.filter((d) => d.is_elapsed);
  const cum = elapsed.length ? Number(elapsed[elapsed.length - 1].cumulative_drift_minor) : 0;
  const spent = txns.reduce((a, t) => {
    if (!counts(t)) return a;
    const d = istDate(t.occurred_at);
    return d >= effFrom && d <= effTo ? a + signed(t) : a;
  }, 0);
  return {
    name: "Internship savings",
    target_minor: TARGET_MINOR,
    target_date: TARGET,
    start_date: START,
    baseline_weekly_minor: BASELINE,
    week_start: week,
    today,
    elapsed_weeks: elapsed.length,
    cumulative_drift_minor: cum,
    remaining_days: remainingDays,
    days_in_week: daysInWeek,
    days_left_in_week: Math.max(daysInclusive(today, effTo), 0),
    allowance_this_week_minor:
      Math.round((BASELINE - (cum * 7) / remainingDays) * (daysInWeek / 7)),
    spent_this_week_minor: spent,
    is_final_week: remainingDays <= 7,
  };
}

// Cash and the "still to come" figures are derived from the ledger too, so the
// landing figure reconciles with the transactions on the Spending tab instead
// of being a number typed in beside them. The horizon totals are the PRD's:
// 4 stipends of 74,250.00 and 90,576.00 of committed outflow across 38 rows.
const OPENING_CASH = 2139576;
const STIPEND = 7425000;
const STIPEND_DATES = ["2026-09-01", "2026-10-01", "2026-11-01", "2026-12-01"];
const COMMITTED_TOTAL = 9057600;
const COMMITTED_COUNT = 38;

function buildProjection(txns: Txn[], g: GoalState): GoalProjection {
  const horizon = daysInclusive(START, TARGET);
  const elapsedDays = Math.min(daysInclusive(START, g.today), horizon);
  const completed = Math.max(elapsedDays - 1, 0);

  const spentAll = txns.reduce((a, t) => (counts(t) ? a + signed(t) : a), 0);
  const before = txns.reduce(
    (a, t) => (counts(t) && istDate(t.occurred_at) < g.today ? a + signed(t) : a), 0);

  // Committed rows already in the ledger, by the link columns [invariant 2].
  let postedMinor = 0, postedCount = 0;
  for (const t of txns) {
    if (t.is_discretionary || t.is_transfer || t.direction !== "debit") continue;
    const d = istDate(t.occurred_at);
    if (d < START || d > g.today) continue;
    postedMinor += Number(t.amount_minor);
    postedCount += 1;
  }
  const landed = STIPEND_DATES.filter((d) => d <= g.today).length;

  // Cash mirrors v_account_balance rather than being inferred from spend: it sums
  // amount_minor over rows that actually moved the account [0012]. Deriving it from
  // spentAll instead was wrong in both new directions -- a type 3 row reduces spend but
  // not the bank, and a settlement moves the bank while contributing nothing to spend.
  const moved = txns.reduce((a, t) => {
    if (!t.affects_balance) return a;
    const d = istDate(t.occurred_at);
    if (d < START || d > g.today) return a;
    return a + (t.direction === "credit" ? Number(t.amount_minor) : -Number(t.amount_minor));
  }, 0);
  const cash = OPENING_CASH + landed * STIPEND + moved;
  const splitwise = 331733;
  const income = (STIPEND_DATES.length - landed) * STIPEND;
  const committed = Math.max(0, COMMITTED_TOTAL - postedMinor);
  const committedCount = Math.max(0, COMMITTED_COUNT - postedCount);

  const cum = Number(g.cumulative_drift_minor);
  const pool = Math.round((BASELINE * horizon) / 7);
  const left = Math.round((BASELINE * g.remaining_days) / 7)
    - cum - Number(g.spent_this_week_minor);
  const landing = cash + splitwise + income - committed - left;

  return {
    target_minor: TARGET_MINOR, target_date: TARGET,
    baseline_weekly_minor: BASELINE,
    baseline_daily_minor: Math.round(BASELINE / 7),
    horizon_days: horizon,
    elapsed_days: elapsedDays,
    completed_days: completed,
    days_to_target: daysInclusive(g.today, TARGET) - 1,
    elapsed_weeks: g.elapsed_weeks,
    cash_minor: cash,
    splitwise_minor: splitwise,
    income_remaining_minor: income,
    income_remaining_count: STIPEND_DATES.length - landed,
    committed_remaining_minor: committed,
    committed_remaining_count: committedCount,
    discretionary_remaining_minor: left,
    discretionary_spent_minor: spentAll,
    discretionary_txn_count: txns.filter(counts).length,
    pool_total_minor: pool,
    pool_left_minor: pool - spentAll,
    spent_before_today_minor: before,
    avg_daily_spend_minor: completed > 0 ? Math.round(before / completed) : null,
    projected_landing_minor: landing,
    surplus_minor: landing - TARGET_MINOR,
  };
}

// v_discretionary_monthly: whole calendar months, not horizon-clipped.
function buildMonths(txns: Txn[]): MonthRow[] {
  const m = new Map<string, number>();
  for (const t of txns) {
    if (!t.counts_spend) continue;
    const key = istDate(t.occurred_at).slice(0, 8) + "01";
    m.set(key, (m.get(key) ?? 0) + signed(t));
  }
  return [...m.entries()].sort().map(([month, spend_minor]) => ({ month, spend_minor }));
}

/* ── assembly ───────────────────────────────────────────────────────────── */

const today = state === "final" ? "2026-12-16" : TODAY;
const baseDrift = buildDrift(LEDGER, today);
const goal = buildGoal(LEDGER, baseDrift, today);

const drift = baseDrift;
const proj = buildProjection(LEDGER, goal);
const months = buildMonths(LEDGER);
const nw: NetWorth = {
  net_worth_minor: Number(proj.cash_minor) + Number(proj.splitwise_minor),
  cash_minor: Number(proj.cash_minor),
  assets_minor: Number(proj.splitwise_minor),
  assets_as_of: addDays(today, -3),
};

/* Mirrors v_reconciliation. The derived side is computed at a date rather than
   typed in, by the same rule buildProjection uses for cash -- so the delta this
   fixture shows is the delta its own ledger implies, and `moved_since` is exactly
   the difference between two derivations rather than a third number that could
   contradict both.

   state=bankgap puts 419.24 of unlogged spending behind the last reading, which
   is the shape the check exists to surface. state=unchecked drops the row's
   confirmed side entirely -- the state the live database has been in since 0001,
   and the one the screen had no way to show before now.                       */
function derivedAt(on: string): number {
  const landed = STIPEND_DATES.filter((d) => d <= on).length;
  const moved = LEDGER.reduce((a, t) => {
    if (!t.affects_balance) return a;
    const d = istDate(t.occurred_at);
    if (d < START || d > on) return a;
    return a + (t.direction === "credit" ? Number(t.amount_minor) : -Number(t.amount_minor));
  }, 0);
  return OPENING_CASH + landed * STIPEND + moved;
}

const recCheckedOn = addDays(today, -5);
const recDerived = derivedAt(recCheckedOn);
const recLeak = state === "bankgap" ? -41924 : 0;
const rec: Reconciliation | null = state === "unchecked" ? {
  account_id: "a1",
  account_name: "SBI Expense",
  derived_minor: Number(proj.cash_minor),
  checked_at: null,
  checked_actual_minor: null,
  checked_derived_minor: null,
  checked_delta_minor: null,
  days_since: null,
  moved_since_minor: null,
} : {
  account_id: "a1",
  account_name: "SBI Expense",
  derived_minor: Number(proj.cash_minor),
  checked_at: recCheckedOn + "T20:00:00+05:30",
  checked_actual_minor: recDerived + recLeak,
  checked_derived_minor: recDerived,
  checked_delta_minor: recLeak,
  days_since: 5,
  moved_since_minor: Number(proj.cash_minor) - recDerived,
};

// Mirrors v_splitwise_position. `state=swgap` leaves the confirmed reading behind on
// purpose so the unaccounted-movement notice renders; without it the two agree and
// there is nothing to see.
const swConfirmedOn = addDays(today, -2);
const swMoves = LEDGER.filter((t) => {
  if (t.is_transfer || t.recurring_rule_id || t.planned_transaction_id) return false;
  return istDate(t.occurred_at) > swConfirmedOn;
}).map((t) => {
  if (!t.affects_balance) return -Number(t.amount_minor);
  // A credit moves the position only when it settles something [0015]; money in
  // for any other reason leaves it alone.
  if (t.direction === "credit") return t.settles_split ? -Number(t.amount_minor) : 0;
  return Number(t.amount_minor) - Number(t.my_share_minor);
});
const swSince = swMoves.reduce((a, v) => a + v, 0);
const swConfirmed = 331733 - (state === "swgap" ? 41924 : 0);
const sw: SplitwisePosition = {
  confirmed_on: swConfirmedOn,
  confirmed_minor: swConfirmed,
  since_minor: swSince,
  expected_minor: swConfirmed + swSince,
  moves_since: swMoves.filter((v) => v !== 0).length,
};

const TABS: [TabId, string][] = [
  ["today", "Today"], ["insights", "Insights"], ["plan", "Plan"],
];

function Preview() {
  const q = p.get("tab") as TabId | null;
  const [tab, setTab] = useState<TabId>(
    q && TABS.some(([id]) => id === q) ? q : "today",
  );
  const [category, setCategory] = useState<string | null>(null);
  const [detail, setDetail] = useState<Txn | null>(null);
  const [adding, setAdding] = useState<null | "expense" | "settle">(
    p.get("sheet") === "add" ? "expense" : p.get("sheet") === "settle" ? "settle" : null,
  );

  return (
    <div className="app">
      <div className="scroller">
        <main className="page">
          <div className="header">
            <div>
              <h1 className="title">
                {tab === "today"
                  ? `${weekday(goal.today)}, ${Number(goal.today.slice(8, 10))} ${monthName(goal.today)}`
                  : TABS.find(([id]) => id === tab)![1]}
              </h1>
            </div>
            <button type="button" className="avatar" aria-label="Account and settings">
              <span aria-hidden="true">SY</span>
            </button>
          </div>

          {LEDGER.length === 0 && tab === "today" && (
            <>
              <SectionHead title="Empty ledger" />
              <Card><p className="lede">Nothing logged. Every screen below is rendering its zero state.</p></Card>
            </>
          )}

          {tab === "today" && (
            <TodayTab g={goal} drift={drift} txns={LEDGER}
                      onAdd={() => setAdding("expense")}
                      onCredits={() => setAdding("settle")} />
          )}
          {tab === "insights" && (
            <InsightsTab g={goal} drift={drift} txns={LEDGER} proj={proj} months={months}
                         initialGrain={p.get("grain") === "month" ? "month" : "week"}
                         onCategory={(c) => { setCategory(c); setTab("plan"); }} />
          )}
          {tab === "plan" && (
            <PlanTab g={goal} nw={nw} proj={proj} sw={sw} rec={rec} txns={LEDGER}
                     category={category} onCategory={setCategory}
                     onOpenTxn={setDetail} onSaved={() => {}} />
          )}
        </main>
      </div>

      {detail && <TxnSheet t={detail} g={goal} onClose={() => setDetail(null)} onSaved={() => {}} />}

      {adding === "expense" && (
        <AddSheet onClose={() => setAdding(null)} onSaved={() => {}} />
      )}
      {adding === "settle" && (
        <SettleSheet onClose={() => setAdding(null)} onSaved={() => {}} />
      )}

      <nav className="tabbar" aria-label="Sections">
        {TABS.map(([id, label]) => (
          <button key={id} type="button"
                  className={"tabitem" + (tab === id ? " on" : "")}
                  onClick={() => setTab(id)}
                  aria-current={tab === id ? "page" : undefined}>
            <TabIcon id={id} />
            <span>{label}</span>
          </button>
        ))}
      </nav>
    </div>
  );
}

createRoot(document.getElementById("root")!).render(<StrictMode><Preview /></StrictMode>);
