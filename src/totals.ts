// Client-side aggregation, extracted so it can be tested against an independent
// oracle rather than only by eye. Every rule here mirrors v_discretionary_txn, which
// is the one place the database decides what counts as discretionary spend.
//
// An adversarial pass found three ways the previous inline version disagreed with that
// view while both were on screen at once:
//
//   * A refund of a discretionary item reduced the weekly chart but not the "Total
//     spent" donut above it, because the donut summed debits only. Two panels, one
//     dataset, different totals.
//   * `!isDiscretionary(t)` is true for a transfer leg, so transfers were counted as
//     committed spend -- the exact filter invariant 6 exists to require.
//   * Both totals were scoped `>= start_date` with no upper bound, while the weekly
//     view clips at target_date, so spend past the horizon reached one and not the
//     other.

import { daysInclusive, istDate, num } from "./money";
import type { Txn } from "./api";

// Both flags come from v_txn_feed. The client no longer decides either one: whether a
// credit nets against spend depends on its parent's commitment links, and a parent
// older than the fetch window is invisible here but always visible to the database.

// A window of IST dates, both ends inclusive. It was the goal's horizon; with the goal
// gone [0043] the app passes sinceWindow() -- from when tracking began, open at the
// far end -- and the tests still pin both ends, because the arithmetic is the same.
export type Horizon = { start_date: string; target_date: string };

export const sinceWindow = (since: string): Horizon =>
  ({ start_date: since, target_date: "9999-12-31" });

const inHorizon = (t: Txn, h: Horizon) => {
  const d = istDate(t.occurred_at);
  return d >= h.start_date && d <= h.target_date;
};

export function discretionaryRows(txns: Txn[], h: Horizon): Txn[] {
  return txns.filter((t) => t.counts_spend && inHorizon(t, h));
}

// Signed in paise: a qualifying refund subtracts. my_share, not amount -- what was
// actually spent, not what left the account [invariant 5].
export const signedMinor = (t: Txn) =>
  t.direction === "debit" ? num(t.my_share_minor) : -num(t.my_share_minor);

export function totalOf(rows: Txn[]): number {
  return rows.reduce((a, t) => a + signedMinor(t), 0);
}

// Convenience wrapper. Callers that need more than one aggregate should filter once
// with discretionaryRows and pass the result around -- the filter costs a date
// conversion per row and there is no reason to pay for it three times.
export function discretionaryTotal(txns: Txn[], h: Horizon): number {
  return totalOf(discretionaryRows(txns, h));
}

// Committed outflow: carries a link column, is not a transfer. Reads amount_minor,
// because committed items are never shared and what left the account is the figure
// that matters here.
export function committedTotal(txns: Txn[], h: Horizon): number {
  return txns
    .filter(
      (t) =>
        !t.is_transfer &&
        !t.is_discretionary &&
        t.direction === "debit" &&
        inHorizon(t, h),
    )
    .reduce((a, t) => a + num(t.amount_minor), 0);
}

export type CategoryTotal = { name: string; minor: number; n: number; pct: number };

export function categoriesOf(rows: Txn[]): CategoryTotal[] {
  const totals = new Map<string, { minor: number; n: number }>();
  for (const t of rows) {
    const k = t.category_name ?? "Uncategorised";
    const cur = totals.get(k) ?? { minor: 0, n: 0 };
    cur.minor += signedMinor(t);
    cur.n += 1;
    totals.set(k, cur);
  }
  const out = [...totals.entries()]
    .map(([name, v]) => ({ name, ...v }))
    .sort((a, b) => b.minor - a.minor || a.name.localeCompare(b.name));
  const pct = sharePercents(out.map((r) => r.minor));
  return out.map((r, i) => ({ ...r, pct: pct[i] }));
}

export function categoryTotals(txns: Txn[], h: Horizon): CategoryTotal[] {
  return categoriesOf(discretionaryRows(txns, h));
}

// Largest remainder. Rounding each share on its own lets a column of percentages add
// up to 99 or 101, which on a screen whose whole claim is that the numbers reconcile
// is the one error a reader will actually notice. Floor everything, then hand the
// leftover points to the largest fractional parts.
//
// A category can be net negative once a refund lands. Negatives take 0% and are left
// out of the basis, so the positives still total exactly 100 -- the alternative is a
// percentage column that sums past 100 to compensate for a negative slice.
/* ── grouping ──────────────────────────────────────────────────────────────
   Both of these were inline in a tab. They are here because they run one IST
   date conversion per row and the screens that need them need them more than
   once, and because grouping by the wrong day boundary is exactly the class of
   bug this module exists to keep in one place.                              */

export type DayGroup = { date: string; items: Txn[] };

// Preserves the order it is given, which is occurred_at descending from the
// fetch. Adjacent rows on the same IST day collapse into one group.
export function dayGroups(txns: Txn[]): DayGroup[] {
  const out: DayGroup[] = [];
  for (const t of txns) {
    const d = istDate(t.occurred_at);
    const last = out[out.length - 1];
    if (last && last.date === d) last.items.push(t);
    else out.push({ date: d, items: [t] });
  }
  return out;
}

// Net discretionary spend per IST day. Rows must already be filtered to what
// counts -- this only adds up what it is handed.
export function netByDay(rows: Txn[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const t of rows) {
    const d = istDate(t.occurred_at);
    m.set(d, (m.get(d) ?? 0) + signedMinor(t));
  }
  return m;
}

/* ── movement ──────────────────────────────────────────────────────────────
   Which categories changed, and by how much, between two equal-length windows
   of days. Discretionary only, because a committed item cannot move: it posts
   itself on a fixed date for a fixed amount.

   The caller clips both windows to the goal horizon, and is responsible for
   not asking when the earlier window has too little history to mean anything
   -- a month-old goal compared against the fortnight before it opened would
   report every category as "new".                                           */

export type Mover = { name: string; now: number; prev: number; delta: number };

/* Below this a "mover" is noise -- a category that happened to be bought on a
   Tuesday. Exported because the screen states the threshold in words ("only moves
   above ₹250 are listed") and a caption that names a number has to read the same
   number the filter uses: the two were separate literals, which is one edit away
   from the screen describing a rule it is not applying. */
export const MOVER_MIN_MINOR = 25_000;

export function categoryMovers(
  txns: Txn[],
  a: { from: string; to: string },
  b: { from: string; to: string },
  minDeltaMinor = MOVER_MIN_MINOR,
): Mover[] {
  const acc = new Map<string, { now: number; prev: number }>();
  const bump = (name: string, key: "now" | "prev", v: number) => {
    const cur = acc.get(name) ?? { now: 0, prev: 0 };
    cur[key] += v;
    acc.set(name, cur);
  };

  for (const t of txns) {
    if (!t.counts_spend) continue;
    const d = istDate(t.occurred_at);
    const name = t.category_name ?? "Uncategorised";
    if (d >= a.from && d <= a.to) bump(name, "now", signedMinor(t));
    else if (d >= b.from && d <= b.to) bump(name, "prev", signedMinor(t));
  }

  return [...acc.entries()]
    .map(([name, v]) => ({ name, now: v.now, prev: v.prev, delta: v.now - v.prev }))
    .filter((m) => Math.abs(m.delta) >= minDeltaMinor)
    .sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta) || x.name.localeCompare(y.name));
}

// Equal-length windows ending yesterday, both clipped to the horizon start.
// Ending yesterday rather than today for the same reason avg_daily_spend does
// [migration 0010]: a day still filling in drags its own window down all
// morning, and here it would drag only the recent one -- inventing a fall.
export function moverWindows(startDate: string, today: string, span = 30):
  { a: { from: string; to: string }; b: { from: string; to: string }; prevDays: number } | null {
  const shift = (iso: string, n: number) => {
    const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
    return new Date(Date.UTC(y, m - 1, d) + n * 86_400_000).toISOString().slice(0, 10);
  };
  const aTo = shift(today, -1);
  if (aTo < startDate) return null;
  const aFrom = shift(aTo, -(span - 1));
  const bTo = shift(aFrom, -1);
  const bFrom = shift(bTo, -(span - 1));
  // How much of the earlier window the goal actually covers.
  const prevDays = bTo < startDate ? 0 : daysInclusive(bFrom < startDate ? startDate : bFrom, bTo);
  return {
    a: { from: aFrom < startDate ? startDate : aFrom, to: aTo },
    b: { from: bFrom < startDate ? startDate : bFrom, to: bTo },
    prevDays,
  };
}

export function sharePercents(values: number[]): number[] {
  const basis = values.map((v) => Math.max(0, v));
  const total = basis.reduce((a, v) => a + v, 0);
  if (total <= 0) return values.map(() => 0);

  const exact = basis.map((v) => (v / total) * 100);
  const out = exact.map(Math.floor);
  let left = 100 - out.reduce((a, v) => a + v, 0);

  const order = exact
    .map((e, i) => ({ i, frac: e - Math.floor(e) }))
    .sort((a, b) => b.frac - a.frac || a.i - b.i);

  for (let k = 0; k < order.length && left > 0; k++, left--) out[order[k].i] += 1;
  return out;
}
