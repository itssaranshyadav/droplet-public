// Independent arithmetic oracle for src/totals.ts.
//
//   node scripts/totals-test.mjs
//
// The oracle below is NOT a copy of the production functions. It is a second
// implementation written from the specification, structured differently on purpose:
//
//   * exact integer arithmetic in BigInt, so an accumulation error in the Number-based
//     production path shows up as a mismatch rather than being reproduced;
//   * explicit loops rather than filter/reduce chains, so a mistake in one is unlikely
//     to be mirrored in the other;
//   * IST dates derived by shifting the epoch by 5h30m and formatting in UTC, rather
//     than by Intl, so a timezone bug in money.ts cannot hide behind the same call.
//
// If the two ever agree only because they share a mistake, that mistake has to have
// been made twice in two different styles.

// Bundled through esbuild exactly as Vite bundles it for the browser, so the code under
// test is the shipped code rather than a hand-transpiled approximation of it.
import { build } from "esbuild";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const work = mkdtempSync(join(tmpdir(), "totals-"));
const out = join(work, "totals.mjs");
await build({
  entryPoints: ["src/totals.ts"], bundle: true, format: "esm", outfile: out, logLevel: "silent",
});
const { categoryTotals, committedTotal, discretionaryTotal, sharePercents } =
  await import(pathToFileURL(out).href);
const moneyOut = join(work, "money.mjs");
await build({
  entryPoints: ["src/money.ts"], bundle: true, format: "esm", outfile: moneyOut, logLevel: "silent",
});
const { addMonths, lastWorkingDay, rupeesToPaise } = await import(pathToFileURL(moneyOut).href);
process.on("exit", () => rmSync(work, { recursive: true, force: true }));

let pass = 0, fail = 0;
const failures = [];

function check(label, expected, actual) {
  const ok = String(expected) === String(actual);
  if (ok) pass++;
  else { fail++; failures.push(`${label}\n    expected ${expected}\n    actual   ${actual}`); }
}

// ── Oracle ────────────────────────────────────────────────────────────────────

const IST_OFFSET_MS = (5 * 60 + 30) * 60 * 1000;

// yyyy-mm-dd in IST, computed without Intl.
function istDay(iso) {
  const shifted = new Date(new Date(iso).getTime() + IST_OFFSET_MS);
  const y = shifted.getUTCFullYear();
  const m = String(shifted.getUTCMonth() + 1).padStart(2, "0");
  const d = String(shifted.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

// Returns { total, byCategory: Map, committed } in BigInt paise.
//
// `universe` is every row the DATABASE can see when it evaluates counts_spend, which is
// not the same as the rows being aggregated: a page of 250 rows still nets a refund
// whose parent sits on another page, because the view resolved the parent server-side.
// Defaulting it to `rows` keeps whole-set calls unchanged.
function oracle(rows, horizon, universe = rows) {
  const byId = new Map();
  for (const r of universe) byId.set(r.id, r);

  let total = 0n;
  let committed = 0n;
  const byCategory = new Map();

  for (const r of rows) {
    const day = istDay(r.occurred_at);
    const inside = day >= horizon.start_date && day <= horizon.target_date;
    if (!inside) continue;

    const linked = r.recurring_rule_id !== null || r.planned_transaction_id !== null;

    // Committed outflow: linked, not a transfer, money leaving.
    if (linked && !r.is_transfer && r.direction === "debit") {
      committed += BigInt(r.amount_minor);
      continue;
    }
    if (linked || r.is_transfer) continue;

    // Discretionary. A credit counts only as a refund of a discretionary parent.
    let counts;
    if (r.direction === "debit") {
      counts = true;
    } else if (r.refund_of === null) {
      counts = false;
    } else {
      const parent = byId.get(r.refund_of);
      counts = parent !== undefined
        && parent.recurring_rule_id === null
        && parent.planned_transaction_id === null;
    }
    if (!counts) continue;

    const signed = r.direction === "debit"
      ? BigInt(r.my_share_minor)
      : -BigInt(r.my_share_minor);
    total += signed;
    const cat = r.category_name === null ? "Uncategorised" : r.category_name;
    byCategory.set(cat, (byCategory.get(cat) ?? 0n) + signed);
  }
  return { total, committed, byCategory };
}

// ── Deterministic generator ───────────────────────────────────────────────────
// Seeded, so a failure is reproducible. Math.random would make a red run unrepeatable.

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

const CATS = ["Food", "Commute", "Travel", "Groceries", "Shopping", "Health", "Misc"];
const HORIZON = { start_date: "2026-08-25", target_date: "2026-12-19" };

function makeDataset(n, seed) {
  const r = rng(seed);
  const rows = [];
  for (let i = 0; i < n; i++) {
    // Dates deliberately straddle both horizon edges.
    const dayOffset = Math.floor(r() * 140) - 5;          // -5 .. +134 from start_date
    const ms = Date.UTC(2026, 7, 25, 0, 0, 0) + dayOffset * 86400000
             + Math.floor(r() * 86400000);
    const linkRoll = r();
    const isTransfer = r() < 0.04;
    const rec = linkRoll < 0.12 ? "rr-" + i : null;
    const plan = linkRoll >= 0.12 && linkRoll < 0.2 ? "pt-" + i : null;
    // Amounts: a spread that includes 1 paisa and 10 lakh.
    const pick = r();
    const amount = pick < 0.25 ? 1
      : pick < 0.5 ? Math.floor(r() * 10000) + 1
      : pick < 0.85 ? Math.floor(r() * 1000000) + 1
      : Math.floor(r() * 100000000) + 1;
    const share = r() < 0.2 ? Math.floor(amount * r()) : amount;
    rows.push({
      id: "t" + i,
      occurred_at: new Date(ms).toISOString(),
      amount_minor: amount,
      my_share_minor: share,
      direction: "debit",
      note: null,
      source: "shortcut",
      is_transfer: isTransfer,
      transfer_group_id: isTransfer ? "g" + i : null,
      recurring_rule_id: rec,
      planned_transaction_id: plan,
      refund_of: null,
      category_name: CATS[Math.floor(r() * CATS.length)],
    });
  }
  // Turn some rows into credits: refunds of a real parent, refunds of a committed
  // parent, and bare settlement credits with no parent at all.
  for (let i = 0; i < rows.length; i += 7) {
    const parent = rows[Math.floor(r() * rows.length)];
    const kind = r();
    rows[i].direction = "credit";
    rows[i].recurring_rule_id = null;
    rows[i].planned_transaction_id = null;
    rows[i].is_transfer = false;
    rows[i].refund_of = kind < 0.6 ? parent.id : kind < 0.8 ? "missing-parent" : null;
    rows[i].my_share_minor = rows[i].amount_minor;
  }
  return rows.map(stamp);
}

// v_txn_feed decides these two in SQL; the harness has to reproduce them or it would be
// testing rows the database could never emit. Written from the view's definition, and
// asserted against the real view in supabase/tests/regression.sql -- this file's job is
// the arithmetic on top of the flags, not the flags themselves.
function stampAll(rows) {
  return rows.map((r, i, all) => stamp(r, i, all));
}

function stamp(row, _i, all) {
  const parent = row.refund_of === null
    ? undefined
    : all.find((p) => p.id === row.refund_of);
  const isDisc = row.recurring_rule_id === null
    && row.planned_transaction_id === null
    && !row.is_transfer;
  return {
    ...row,
    is_discretionary: isDisc,
    counts_spend: isDisc && (row.direction === "debit" || (
      row.refund_of !== null && parent !== undefined
      && parent.recurring_rule_id === null && parent.planned_transaction_id === null)),
  };
}

// ── Property tests over generated datasets ────────────────────────────────────

for (const n of [0, 1, 10, 100, 1000, 10000]) {
  for (const seed of [1, 2, 3]) {
    const rows = makeDataset(n, seed * 7919 + n);
    const exp = oracle(rows, HORIZON);

    check(`n=${n} seed=${seed} discretionary total`,
          exp.total, BigInt(discretionaryTotal(rows, HORIZON)));
    check(`n=${n} seed=${seed} committed total`,
          exp.committed, BigInt(committedTotal(rows, HORIZON)));

    const cats = categoryTotals(rows, HORIZON);

    // INV: sum of category totals == overall total.
    const catSum = cats.reduce((a, c) => a + BigInt(c.minor), 0n);
    check(`n=${n} seed=${seed} sum(categories) == total`, exp.total, catSum);

    // Every category matches the oracle's independently built map.
    for (const c of cats) {
      check(`n=${n} seed=${seed} category ${c.name}`,
            exp.byCategory.get(c.name) ?? 0n, BigInt(c.minor));
    }

    // INV: percentages are whole numbers summing to exactly 100 whenever any
    // positive category exists.
    const anyPositive = cats.some((c) => c.minor > 0);
    const pctSum = cats.reduce((a, c) => a + c.pct, 0);
    check(`n=${n} seed=${seed} percentages sum`, anyPositive ? 100 : 0, pctSum);

    // INV: order does not change any total.
    const shuffled = rows.slice().reverse();
    check(`n=${n} seed=${seed} order-independent total`,
          exp.total, BigInt(discretionaryTotal(shuffled, HORIZON)));

    // INV: recomputation is stable.
    check(`n=${n} seed=${seed} idempotent`,
          discretionaryTotal(rows, HORIZON), discretionaryTotal(rows, HORIZON));

    // INV: pagination cannot change a total. Page the set, aggregate each page, and the
    // parts must reconstruct the whole -- refund parents straddling a page boundary
    // included, which is exactly what moving the rule into SQL bought.
    let paged = 0n;
    for (let off = 0; off < rows.length; off += 250) {
      paged += BigInt(discretionaryTotal(rows.slice(off, off + 250), HORIZON));
    }
    check(`n=${n} seed=${seed} pagination invariant`, exp.total, paged);

    // INV: removing one row changes the total by exactly that row's contribution.
    if (n > 0) {
      const victim = rows.find((t) => t.direction === "debit"
        && t.recurring_rule_id === null && t.planned_transaction_id === null
        && !t.is_transfer
        && istDay(t.occurred_at) >= HORIZON.start_date
        && istDay(t.occurred_at) <= HORIZON.target_date);
      if (victim) {
        // Re-stamped, because deleting a row is a database event: the view re-evaluates
        // counts_spend on the next read, and a credit whose parent has just been
        // deleted stops netting. Carrying the old flags would test a state the database
        // cannot be in.
        const without = stampAll(rows.filter((t) => t.id !== victim.id));
        check(`n=${n} seed=${seed} delete matches oracle`,
              oracle(without, HORIZON).total, BigInt(discretionaryTotal(without, HORIZON)));
        // And the removal moves the total by exactly the victim's own contribution.
        const delta = exp.total - oracle(without, HORIZON).total;
        const own = victim.counts_spend
          && istDay(victim.occurred_at) >= HORIZON.start_date
          && istDay(victim.occurred_at) <= HORIZON.target_date
          ? BigInt(victim.my_share_minor) : 0n;
        // Equal unless the victim was itself somebody's refund parent, in which case
        // the orphaned credit stops netting too and the gap is that credit.
        const orphanCredit = rows
          .filter((t) => t.refund_of === victim.id && t.counts_spend
                      && istDay(t.occurred_at) >= HORIZON.start_date
                      && istDay(t.occurred_at) <= HORIZON.target_date)
          .reduce((a, t) => a - BigInt(t.my_share_minor), 0n);
        check(`n=${n} seed=${seed} delete moves total by the row's own amount`,
              own + orphanCredit, delta);
      }
    }
  }
}

// ── Adversarial datasets ──────────────────────────────────────────────────────

// Single-row helper. Flags are stamped the same way, against whatever set is passed as
// `peers` so a refund can find its parent.
const raw = (over) => ({
  id: "x", occurred_at: "2026-09-01T12:00:00+05:30", amount_minor: 0,
  my_share_minor: 0, direction: "debit", note: null, source: "manual",
  is_transfer: false, transfer_group_id: null, recurring_rule_id: null,
  planned_transaction_id: null, refund_of: null, category_name: "Food", ...over,
});
const base = (over) => stamp(raw(over), 0, [raw(over)]);

// A — empty
check("A empty total", 0n, BigInt(discretionaryTotal([], HORIZON)));
check("A empty categories", 0, categoryTotals([], HORIZON).length);
check("A empty percentages", "[]", JSON.stringify(sharePercents([])));

// B — one 100.00 expense
check("B single", 10000n,
      BigInt(discretionaryTotal([base({ id: "b", amount_minor: 10000, my_share_minor: 10000 })],
                                HORIZON)));

// C — spend fully refunded nets to zero
const c = stampAll([
  raw({ id: "c1", amount_minor: 1000000, my_share_minor: 1000000 }),
  raw({ id: "c2", amount_minor: 1000000, my_share_minor: 1000000, direction: "credit",
        refund_of: "c1", occurred_at: "2026-09-02T12:00:00+05:30" }),
]);
check("C refunded to zero", 0n, BigInt(discretionaryTotal(c, HORIZON)));

// D — net negative (refund larger than remaining spend in the window)
const d = stampAll([
  raw({ id: "d1", amount_minor: 500000, my_share_minor: 500000 }),
  raw({ id: "d0", amount_minor: 750000, my_share_minor: 750000,
        occurred_at: "2026-08-01T12:00:00+05:30" }),                 // outside horizon
  raw({ id: "d2", amount_minor: 750000, my_share_minor: 750000, direction: "credit",
        refund_of: "d0", occurred_at: "2026-09-03T12:00:00+05:30" }),
]);
check("D net negative", -250000n, BigInt(discretionaryTotal(d, HORIZON)));

// E — 10,000 rows of 1 paisa must total exactly 100.00, with no float drift
const e = Array.from({ length: 10000 }, (_, i) =>
  base({ id: "e" + i, amount_minor: 1, my_share_minor: 1 }));
check("E 10k x 1 paisa", 10000n, BigInt(discretionaryTotal(e, HORIZON)));

// F — large amounts, near the top of what Number can hold exactly in paise
const f = Array.from({ length: 1000 }, (_, i) =>
  base({ id: "f" + i, amount_minor: 100000000, my_share_minor: 100000000 }));
check("F 1000 x 10,00,000.00", 100000000000n, BigInt(discretionaryTotal(f, HORIZON)));

// G — 120 categories, percentages must still land on exactly 100
const g = Array.from({ length: 120 }, (_, i) =>
  base({ id: "g" + i, amount_minor: i + 1, my_share_minor: i + 1,
         category_name: "C" + i }));
const gCats = categoryTotals(g, HORIZON);
check("G 120 categories present", 120, gCats.length);
check("G percentages sum to 100", 100, gCats.reduce((a, c) => a + c.pct, 0));

// H — boundary dates, IST
const h = [
  base({ id: "h1", occurred_at: "2026-08-25T00:00:00+05:30", amount_minor: 100, my_share_minor: 100 }),
  base({ id: "h2", occurred_at: "2026-08-24T23:59:59+05:30", amount_minor: 200, my_share_minor: 200 }),
  base({ id: "h3", occurred_at: "2026-12-19T23:59:59+05:30", amount_minor: 400, my_share_minor: 400 }),
  base({ id: "h4", occurred_at: "2026-12-20T00:00:00+05:30", amount_minor: 800, my_share_minor: 800 }),
  // 04:00 IST is the previous day in UTC. A UTC bucket drops this one.
  base({ id: "h5", occurred_at: "2026-08-25T04:00:00+05:30", amount_minor: 1600, my_share_minor: 1600 }),
];
check("H boundaries", 100n + 400n + 1600n, BigInt(discretionaryTotal(h, HORIZON)));

// I — identical rows with distinct ids stay distinct
const i9 = Array.from({ length: 5 }, (_, k) =>
  base({ id: "i" + k, amount_minor: 20000, my_share_minor: 20000 }));
check("I duplicates counted separately", 100000n, BigInt(discretionaryTotal(i9, HORIZON)));

// Transfers never reach either total, however they are paired.
const x = [
  base({ id: "x1", amount_minor: 100000, my_share_minor: 100000, is_transfer: true,
         transfer_group_id: "g" }),
  base({ id: "x2", amount_minor: 100000, my_share_minor: 100000, is_transfer: true,
         transfer_group_id: "g", direction: "credit" }),
  base({ id: "x3", amount_minor: 100000, my_share_minor: 100000, is_transfer: true,
         transfer_group_id: "g", recurring_rule_id: "rr" }),
];
check("transfers excluded from discretionary", 0n, BigInt(discretionaryTotal(x, HORIZON)));
check("transfers excluded from committed", 0n, BigInt(committedTotal(x, HORIZON)));

// Percentage edge cases.
check("pct all zero", "[0,0]", JSON.stringify(sharePercents([0, 0])));
check("pct single", "[100]", JSON.stringify(sharePercents([7])));
check("pct thirds sum to 100", 100, sharePercents([1, 1, 1]).reduce((a, v) => a + v, 0));
check("pct negative slice takes zero",
      "[100,0]", JSON.stringify(sharePercents([500, -100])));
check("pct tiny slice not rounded away into a wrong sum", 100,
      sharePercents([999999, 1, 1, 1]).reduce((a, v) => a + v, 0));

// Aggregation cost. Not a benchmark -- a guard against reintroducing a per-row
// Intl.DateTimeFormat construction, which is what made this 575 ms for 2,000 rows.
// The ceiling is deliberately loose so a slow CI box does not go red for no reason;
// the regression it protects against was more than an order of magnitude worse.
{
  const rows = Array.from({ length: 2000 }, (_, i) =>
    base({ id: "p" + i, amount_minor: 12345, my_share_minor: 12345,
           occurred_at: new Date(Date.UTC(2026, 8, 1) + i * 1000).toISOString(),
           categories: { name: "C" + (i % 7) } }));
  const t0 = performance.now();
  discretionaryTotal(rows, HORIZON);
  categoryTotals(rows, HORIZON);
  committedTotal(rows, HORIZON);
  const ms = performance.now() - t0;
  check(`2000-row aggregation under 250ms (was ${ms.toFixed(0)}ms)`, true, ms < 250);
}

// The note field is attacker-controlled: the ingest endpoint takes it verbatim from the
// Shortcut and the database stores it as text, correctly. What keeps a script tag inert
// is that React escapes text children, and that holds only while nothing reaches for
// raw HTML. Verified in the browser -- an <img src=x onerror=...> note produced zero
// img elements and rendered as literal characters -- and guarded here so a later edit
// cannot quietly reintroduce the hole.
{
  const files = readdirSync("src").filter((f) => /\.(tsx?|ts)$/.test(f));
  const offenders = files.filter((f) =>
    /dangerouslySetInnerHTML|\.innerHTML|insertAdjacentHTML|document\.write/
      .test(readFileSync(join("src", f), "utf8")));
  check("no raw-HTML sink in src/ (note field is attacker-controlled)",
        "[]", JSON.stringify(offenders));
}

// Month stepping and the stipend's pay day [0035]. The oracle walks days back from the
// month end one at a time instead of computing an offset, and steps months by counting
// forward through a calendar table, so it shares no arithmetic with the production code.
{
  const DIM = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  const leap = (y) => (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const dim = (y, m) => (m === 2 && leap(y) ? 29 : DIM[m - 1]);
  const iso = (y, m, d) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  // 2026-01-01 is a Thursday; count days forward from it to find the weekday.
  const weekday = (y, m, d) => {
    let n = 0, yy = 2026, mm = 1, dd = 1;
    const target = y * 10000 + m * 100 + d;
    while (yy * 10000 + mm * 100 + dd < target) {
      n++; dd++;
      if (dd > dim(yy, mm)) { dd = 1; mm++; if (mm > 12) { mm = 1; yy++; } }
    }
    return (4 + n) % 7;                       // 0 Sun .. 6 Sat, Thursday = 4
  };
  const oracleLwd = (y, m) => {
    let d = dim(y, m);
    while ([0, 6].includes(weekday(y, m, d))) d--;
    return iso(y, m, d);
  };
  // Every month of the horizon and a year either side: 2026 only, since the oracle
  // counts forward from 2026-01-01.
  const bad = [];
  for (let m = 1; m <= 12; m++) {
    const got = lastWorkingDay(iso(2026, m, 1));
    if (got !== oracleLwd(2026, m)) bad.push(`${m}: ${got} vs ${oracleLwd(2026, m)}`);
  }
  check("lastWorkingDay agrees with a day-by-day oracle for every month of 2026", "[]", JSON.stringify(bad));
  check("the stipend dates: Wed 30 Sep, Fri 30 Oct (31st is a Saturday), Mon 30 Nov",
        "2026-09-30,2026-10-30,2026-11-30",
        [lastWorkingDay("2026-09-30"), lastWorkingDay("2026-10-15"), lastWorkingDay("2026-11-01")].join(","));
  // The bug this replaced: Date.UTC(y, m, 31) rolls 31 Aug into 1 Oct and skips September.
  let step = "2026-08-31"; const walked = [];
  for (let i = 0; i < 5; i++) { walked.push(step); step = addMonths(step, 1); }
  check("stepping monthly from 31 Aug clamps rather than rolling over",
        "2026-08-31,2026-09-30,2026-10-30,2026-11-30,2026-12-30", walked.join(","));
  check("a leap day steps a year to 28 Feb", "2025-02-28", addMonths("2024-02-29", 12));
  check("a 31st clamps into a short month, and December rolls the year",
        "2026-02-28,2027-01-15", addMonths("2026-01-31", 1) + "," + addMonths("2026-12-15", 1));
}

// Typed rupees to whole paise with no float multiplication in the way [0036]. 4.85 * 100
// is 484.99999999999994 in IEEE-754 before anything rounds it.
{
  const cases = [["812.37", 81237], ["813", 81300], ["4.85", 485], ["0.1", 10],
                 ["0.07", 7], ["  12.5 ", 1250], ["1.234", null], ["", null],
                 ["-1", null], ["1,234", null], ["1e3", null], ["12.", null]];
  const bad = cases.filter(([t, want]) => rupeesToPaise(t) !== want)
                   .map(([t, want]) => `${JSON.stringify(t)} -> ${rupeesToPaise(t)} (want ${want})`);
  check("rupeesToPaise is exact and refuses anything but digits with up to two decimals",
        "[]", JSON.stringify(bad));
  check("the product really is inexact before rounding, which is why the string is split instead",
        true, 4.85 * 100 !== 485);
}

// Number safety headroom, stated rather than assumed.
const maxRupees = Number.MAX_SAFE_INTEGER / 100;
check("paise stay inside Number's exact-integer range", true, maxRupees > 9e13);

console.log(`\n${pass} passed, ${fail} failed`);
for (const f2 of failures) console.log("FAIL  " + f2);
process.exit(fail === 0 ? 0 : 1);
