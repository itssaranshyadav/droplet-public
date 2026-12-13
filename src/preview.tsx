// Dev-only harness. Renders the signed-in screens against fixed data so the UI can
// be screenshotted and audited without a session or a password.
//
// Not shipped: Vite's build input is index.html only, so preview.html never reaches
// dist/. Verify with `grep -r preview dist/` after a build.
//
//   /preview.html?tab=today|insights
//                &data=sparse|full
//                &state=over|fresh|empty|unchecked|bankgap
//                &wallet=open
//                &grain=week|month|split          (Insights)
//                &sheet=account|add|settle|oneoff|lists|move|moneyin|fresh|bank|splitwise
//
//   sparse  3 Sep 2026, the first tracked week still running: no complete week, so
//           no usual week yet.
//   full    7 Nov 2026, ten complete weeks behind it, a refund that nets, a
//           settlement credit and committed rows that must not count.
//   over    full, plus a heavy Saturday that takes the week past a usual one.
//   fresh   full, with "Start fresh" pressed this Monday: no complete week since,
//           so the carried figure stands in.
//
//   unchecked / bankgap  the bank card and the bank sheet in their two notice states.
//
// EVERY FIGURE IS DERIVED FROM THE LEDGER BELOW, not typed in beside it. spendWeeks()
// and forecast() transcribe v_spend_week and v_spend_forecast [0043], so the harness
// cannot show a usual week the database would not produce. The wallet balances are
// typed: they come from the bank, not the ledger.

import { StrictMode, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { addDays, istDate, mondayOf } from "./money";
import type { MonthRow, Reconciliation, SpendForecast, SpendWeek, Txn, WeekAhead } from "./api";
import { ListRow, SectionHead, TabIcon, type TabId } from "./Bits";
import TodayTab from "./TodayTab";
import InsightsTab, { type Grain } from "./InsightsTab";
import SpendingTab from "./SpendingTab";
import TxnSheet from "./TxnSheet";
import Wallet, { useWalletPull, type WalletCard } from "./Wallet";
import AddSheet, { SettleSheet } from "./AddSheet";
import { AddCommitmentSheet } from "./CommitmentsSheet";
import {
  BankSheet, MoveToSavingsSheet, SavingsMoneyInSheet, SplitwiseSheet, StartFreshSheet,
} from "./AccountSheets";
import Sheet from "./Sheet";
import AccountSheet from "./AccountSheet";
import { useHideOnScroll } from "./useHideOnScroll";
import "./styles.css";
import "./theme";

const p = new URLSearchParams(location.search);
const data = p.get("data") ?? "sparse";
const state = p.get("state");

const STARTS_ON = "2026-08-31";
const DECAY = 0.7;
// `today=YYYY-MM-DD` moves the clock, e.g. to a Monday to see every later day's line.
const TODAY = p.get("today") ?? (data === "full" ? "2026-11-07" : "2026-09-03");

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

// Deterministic, so a screenshot taken today matches one taken next week.
let s = 7;
const rnd = () => ((s = (s * 1103515245 + 12345) % 2147483648) / 2147483648);

const DAILY: [string, number, number][] = [
  // category, chance per day, typical rupees
  ["Food", 0.95, 320], ["Commute", 0.7, 140], ["Groceries", 0.35, 520],
  ["Shopping", 0.12, 1100], ["Health", 0.06, 450], ["Misc", 0.2, 260], ["Travel", 0.05, 1800],
];

function ledger(through: string): Txn[] {
  const rows: Txn[] = [];
  for (let d = "2026-08-25"; d <= through; d = addDays(d, 1)) {
    for (const [cat, chance, typical] of DAILY) {
      if (rnd() > chance) continue;
      const rupees = Math.round(typical * (0.45 + rnd() * 1.2) * 100) / 100;
      const hh = String(9 + Math.floor(rnd() * 13)).padStart(2, "0");
      rows.push(tx(`${d}T${hh}:${rnd() > 0.5 ? "10" : "40"}:00+05:30`, rupees, cat));
    }
  }
  // Rows that must not reach the usual week: committed, a one-off, a settlement
  // credit, and someone else's card settled up (my_share 0).
  for (const d of ["2026-09-20", "2026-10-20"]) {
    if (d <= through) rows.push(tx(`${d}T09:00:00+05:30`, 12500, "Rent",
      { source: "autopost", recurring_rule_id: "r-rent" }));
  }
  if ("2026-10-05" <= through) {
    rows.push(tx("2026-10-05T18:00:00+05:30", 3600, "Shopping",
      { source: "app", planned_transaction_id: "p-earphones", note: "Earphones" }));
    const parent = tx("2026-10-06T13:00:00+05:30", 640, "Groceries");
    rows.push(parent, tx("2026-10-07T11:00:00+05:30", 240, "Groceries",
      { direction: "credit", refund_of: parent.id, source: "app", note: "Refund" }));
    rows.push(tx("2026-10-09T20:00:00+05:30", 800, "Misc",
      { direction: "credit", source: "app", my_share_minor: 0, settles_split: true }));
  }
  if (state === "over") {
    rows.push(tx(`${TODAY}T20:30:00+05:30`, 3400, "Food", { note: "Farewell dinner" }));
  }
  return rows.sort((a, b) => b.occurred_at.localeCompare(a.occurred_at));
}

const TXNS: Txn[] = state === "empty" ? [] : ledger(TODAY);

/* ── v_spend_week and v_spend_forecast, transcribed ────────────────────── */

const roundHalfAway = (x: number) => Math.sign(x) * Math.round(Math.abs(x));

function spendWeeks(txns: Txn[], today: string, startsOn: string): SpendWeek[] {
  const thisWeek = mondayOf(today);
  const out: SpendWeek[] = [];
  for (let w = startsOn; w <= thisWeek; w = addDays(w, 7)) {
    const end = addDays(w, 6);
    let spend = 0;
    for (const t of txns) {
      if (!t.counts_spend) continue;
      const d = istDate(t.occurred_at);
      if (d < w || d > end) continue;
      spend += (t.direction === "debit" ? 1 : -1) * Number(t.my_share_minor);
    }
    out.push({ week_start: w, week_end: end, spend_minor: spend, is_complete: w < thisWeek });
  }
  return out;
}

function forecast(txns: Txn[], today: string, startsOn: string, carry: number | null): SpendForecast {
  const thisWeek = mondayOf(today);
  const weeks = spendWeeks(txns, today, startsOn);
  const done = weeks.filter((w) => w.is_complete).reverse();   // age 0 first
  let n = 0, d = 0;
  done.forEach((w, age) => { n += Number(w.spend_minor) * DECAY ** age; d += DECAY ** age; });
  const weekly = d > 0 ? roundHalfAway(n / d) : carry;
  const spent = Number(weeks.find((w) => w.week_start === thisWeek)?.spend_minor ?? 0);
  const dow = Math.round((Date.parse(today) - Date.parse(thisWeek)) / 86_400_000);
  return {
    weekly_minor: weekly,
    weeks_used: done.length,
    uses_carry: done.length === 0,
    decay: DECAY,
    starts_on: startsOn,
    week_start: thisWeek,
    today,
    spent_this_week_minor: spent,
    left_this_week_minor: weekly === null ? null : weekly - spent,
    days_left_in_week: 7 - dow,
  };
}

const settled = forecast(TXNS, TODAY, STARTS_ON, null);
const FRESH_FROM = mondayOf(TODAY);
const F: SpendForecast = state === "fresh"
  ? forecast(TXNS, TODAY, FRESH_FROM, Number(settled.weekly_minor))
  : settled;
const WEEKS = spendWeeks(TXNS, TODAY, state === "fresh" ? FRESH_FROM : STARTS_ON);

// v_discretionary_monthly: whole calendar months, IST, counts_spend.
const MONTHS: MonthRow[] = (() => {
  const by = new Map<string, number>();
  for (const t of TXNS) {
    if (!t.counts_spend) continue;
    const m = istDate(t.occurred_at).slice(0, 8) + "01";
    by.set(m, (by.get(m) ?? 0) + (t.direction === "debit" ? 1 : -1) * Number(t.my_share_minor));
  }
  return [...by.entries()].sort().map(([month, spend_minor]) => ({ month, spend_minor }));
})();

// balance_on(Sunday): the 8 Nov streaming charge falls inside the full fixture's week.
const AHEAD: WeekAhead = data === "full"
  ? { bills_minor: 11900, bills_count: 1, income_minor: 0, income_count: 0 }
  : { bills_minor: 0, bills_count: 0, income_minor: 0, income_count: 0 };

// balance_path and balance_on, transcribed for the fixture: the bank now, less a usual day
// each day from tomorrow, rent on the 20th, a subscription on the 3rd, the stipend on the last
// working day. Enough to draw the real shape: a slide, a cliff, a jump.
const loadAhead = async (onDate: string) => {
  const now = 2345678, daily = Math.round(Number(F.weekly_minor ?? 0) / 7);
  const steps: [string, number][] = [["2026-11-20", -1250000], ["2026-11-30", 5000000],
    ["2026-12-03", -49900], ["2026-12-20", -1250000], ["2026-12-31", 5000000]];
  const path: { on_date: string; projected_minor: number }[] = [];
  let bills = 0, income = 0, nb = 0, ni = 0;
  for (let d = TODAY, i = 0; d <= onDate && i < 367; d = addDays(d, 1), i++) {
    for (const [sd, v] of steps) if (sd === d && i > 0) {
      if (v < 0) { bills -= v; nb++; } else { income += v; ni++; }
    }
    path.push({ on_date: d, projected_minor: now - daily * i - bills + income });
  }
  const last = path[path.length - 1];
  return { path, row: {
    asked_for: last.on_date, days_ahead: path.length - 1, bank_now_minor: now,
    avg_daily_minor: daily, discretionary_minor: daily * (path.length - 1),
    committed_minor: bills, committed_count: nb, income_minor: income, income_count: ni,
    projected_minor: last.projected_minor } };
};

const SINCE = "2026-08-25";
const CARDS: WalletCard[] = [
  { id: "a-bank", kind: "spend", name: "Demo bank", caption: "Spending", minor: 2345678,
    foot: state === "unchecked" ? "Never checked"
      : state === "bankgap" ? "Off by ₹412.50 when checked 4 Nov" : "Checked 4 Nov, it agreed" },
  { id: "a-save", kind: "save", name: "Savings", caption: "Not for spending", minor: 4000000,
    foot: "Checked 2 Nov, it agreed" },
  { id: "sw", kind: "split", name: "Splitwise", caption: "Owed to you", minor: 152040,
    foot: "Reading confirmed 1 Nov" },
];
const REC: Reconciliation = {
  account_id: "a-bank", account_name: "Demo bank", derived_minor: 2345678,
  checked_at: state === "unchecked" ? null : "2026-11-04T19:20:00+05:30",
  checked_actual_minor: state === "unchecked" ? null : 2304178,
  checked_derived_minor: state === "unchecked" ? null : 2345678,
  checked_delta_minor: state === "unchecked" ? null : state === "bankgap" ? -41250 : 0,
  days_since: 3, moved_since_minor: 120000,
};

/* ── shell, as Home draws it ────────────────────────────────────────────── */

const TABS: [TabId, string][] = [["today", "Today"], ["insights", "Insights"]];
const FULL_DATE = new Intl.DateTimeFormat("en-IN",
  { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });

function Harness() {
  const [tab, setTab] = useState<TabId>((p.get("tab") as TabId) ?? "today");
  const [sheet, setSheet] = useState<string | null>(p.get("sheet"));
  const [detail, setDetail] = useState<Txn | null>(null);
  const [category, setCategory] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const barAway = useHideOnScroll(scroller);
  const [condensed, setCondensed] = useState(false);
  const pull = useWalletPull(scroller, tab === "insights");

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const on = () => setCondensed(el.scrollTop > 44);
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  }, []);
  // A tab change puts the wallet away. Declared before the ?wallet=open effect so
  // that on first render the URL wins.
  useEffect(() => { pull.setOpen(false); scroller.current?.scrollTo({ top: 0 }); }, [tab]);
  useEffect(() => { if (p.get("wallet") === "open") pull.setOpen(true); }, []);

  const close = () => setSheet(null);
  const title = TABS.find(([id]) => id === tab)![1];
  return (
    <div className="app">
      <div className={"navbar" + (condensed ? " on" : "")} aria-hidden={!condensed}>
        <div className="inner"><h2>{title}</h2></div>
      </div>
      <div ref={scroller} className="scroller">
        <main className="page">
          {tab === "insights" && (
            <Wallet cards={CARDS} netWorth={2345678 + 4000000 + 152040}
                    open={pull.open} pull={pull.pull}
                    onOpen={() => pull.setOpen(true)} onClose={() => pull.setOpen(false)}
                    actions={{
                      onCheck: (c) => setSheet(c.kind === "split" ? "splitwise" : "bank"),
                      onMove: () => setSheet("move"),
                      onMoneyIn: () => setSheet("moneyin"),
                    }} />
          )}
          <div className="header">
            <div>
              <h1 className="title">{title}</h1>
              {tab === "today" && (
                <p className="subtitle">{FULL_DATE.format(new Date(TODAY + "T00:00:00Z"))}</p>
              )}
            </div>
            <button type="button" className="avatar" aria-label="Account and settings"
                    onClick={() => setSheet("account")}>
              <span aria-hidden="true">SY</span>
            </button>
          </div>

          {tab === "today" && (
            <TodayTab f={F} ahead={AHEAD} txns={TXNS} today={TODAY}
                      onAdd={() => setSheet("add")} onSettle={() => setSheet("settle")}
                      onOneOff={() => setSheet("oneoff")} onCommitments={() => setSheet("lists")}
                      onIncome={() => setSheet("lists")} />
          )}
          {tab === "insights" && (
            <>
              <InsightsTab f={F} weeks={WEEKS} txns={TXNS} months={MONTHS} since={SINCE}
                           loadAhead={loadAhead}
                           onStartFresh={() => setSheet("fresh")}
                           onBills={() => {}}
                           netWorthNow={2345678 + 4000000 + 152040}
                           initialGrain={(p.get("grain") as Grain) ?? "week"} />
              <SectionHead title="Transactions" />
              <SpendingTab today={TODAY} weekStart={F.week_start} since={SINCE} txns={TXNS}
                           category={category} onCategory={setCategory} onOpenTxn={setDetail} />
            </>
          )}
        </main>
      </div>

      <nav className={"tabbar" + (barAway ? " away" : "")} aria-label="Sections"
           style={{ "--tab-count": TABS.length } as React.CSSProperties}>
        {TABS.map(([id, label]) => (
          <button key={id} type="button" className={"tabitem" + (tab === id ? " on" : "")}
                  onClick={() => setTab(id)} aria-current={tab === id ? "page" : undefined}>
            <TabIcon id={id} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      {detail && <TxnSheet t={detail} startsOn={F.starts_on} onClose={() => setDetail(null)}
                           onSaved={() => {}} />}
      {sheet === "account" && (
        <AccountSheet email="you@example.com" onClose={close} onSignOut={() => {}} />
      )}
      {sheet === "add" && <AddSheet onClose={close} onSaved={() => {}} />}
      {sheet === "settle" && <SettleSheet onClose={close} onSaved={() => {}} />}
      {sheet === "oneoff" && <AddCommitmentSheet onClose={close} onSaved={() => {}} />}
      {sheet === "move" && <MoveToSavingsSheet onClose={close} onSaved={() => {}} />}
      {sheet === "moneyin" && <SavingsMoneyInSheet onClose={close} onSaved={() => {}} />}
      {sheet === "fresh" && (
        <StartFreshSheet weekly={F.weekly_minor === null ? null : Number(F.weekly_minor)}
                         onClose={close} onSaved={() => {}} />
      )}
      {sheet === "bank" && (
        <BankSheet accountId="a-bank" name="Demo bank" derived={2345678} rec={REC}
                   onClose={close} onSaved={() => {}} />
      )}
      {sheet === "splitwise" && (
        <SplitwiseSheet current={152040} asOf="2026-11-01" expected={152040}
                        onClose={close} onSaved={() => {}} />
      )}
      {/* Commitments and Income both read the database on open, so the row they are
          lists of is fixtured instead, with the longest strings either produces. Ten
          rows, so the sheet has to reach full height. */}
      {sheet === "lists" && (
        <Sheet title="Commitments" subtitle="Auto-pays post themselves; the rest you post"
               onClose={close}>
          <div className="panel" style={{ marginTop: 14 }}>
            {LIST_ROWS.map(([name, meta, value]) => (
              <ListRow key={name} name={name} meta={meta} value={value} onClick={() => {}} />
            ))}
          </div>
          {/* An opened row, the stipend's: its fields sit inside the row's own
              outline, which is where a 100%-wide field once ran off the right edge. */}
          <div className="prowitem">
            <ListRow name="Stipend" meta="next 30 Nov · 2 still to come" value="₹50,000.00"
                     open onClick={() => {}} />
            <label className="label" htmlFor="fx-amt">Amount, rupees</label>
            <input id="fx-amt" className="input big num" type="text" inputMode="decimal"
                   defaultValue="50000.00" />
            <label className="label" htmlFor="fx-date">Date it landed</label>
            <input id="fx-date" className="input" type="date" defaultValue="2026-11-08" />
            <label className="label" htmlFor="fx-time">Time</label>
            <input id="fx-time" className="input" type="time" defaultValue="03:00" />
            <button type="button" className="btn second">Log as received</button>
            <div className="segmented" role="group" aria-label="How was it paid">
              <button type="button" className="on" aria-pressed="true">I paid</button>
              <button type="button" aria-pressed="false">On Splitwise</button>
            </div>
            <button type="button" className="toggle" aria-pressed="false">
              <span className="box" aria-hidden="true" />
              <span>Also change the later ones: Recharge Dec (24 Dec)</span>
            </button>
            <button type="button" className="btn quiet">Cancel this</button>
            <button type="button" className="btn quiet">Remove this one</button>
            <button type="button" className="btn quiet">Stop repeating</button>
          </div>
        </Sheet>
      )}
    </div>
  );
}

const LIST_ROWS: [string, string, string][] = [
  ["Rent", "Monthly, next 20 Nov, ends 20 Dec", "₹12,500.00"],
  ["Cloud storage", "Monthly, next 3 Dec", "₹499.00"],
  ["Phone plan", "Monthly, next 16 Nov", "₹399.00"],
  ["Video streaming", "Monthly, next 7 Dec", "₹149.00"],
  ["Music streaming", "Monthly, next 8 Nov", "₹119.00"],
  ["Furniture rental Nov", "due 30 Nov · monthly", "₹1,250.00"],
  ["Recharge Nov", "due 18 Nov · every 28 days", "₹299.00"],
  ["Data pack Dec", "due 23 Dec · every 84 days", "₹649.00"],
  ["Electricity Nov", "due 5 Dec", "₹950.00"],
  ["Stipend", "Monthly, last working day, next 30 Nov", "₹50,000.00"],
];

createRoot(document.getElementById("root")!).render(<StrictMode><Harness /></StrictMode>);
