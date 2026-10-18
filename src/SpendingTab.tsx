import { useMemo, useState } from "react";
import {
  addDays, dm, dmy, endOfMonth, inrExact, istDate, istTime, num, weekday,
} from "./money";
import { TXN_LIMIT, type GoalState, type Txn } from "./api";
import { categoriesOf, dayGroups, discretionaryRows, signedMinor, totalOf } from "./totals";
import { Card, CategoryRows, Glyph, Icon, catColor } from "./Bits";
import Sheet from "./Sheet";

/* Spending — the ledger.
   ──────────────────────────────────────────────────────────────────────────
   One continuous list with sticky date headers, rather than a card per day.
   The card-per-day version turned a scan into a stack of separate objects and
   pushed the first transaction 1,200px down the old Expenses tab.

   Amounts sit in plain ink. Painting every debit alarm-red made colour carry
   no information -- almost every row is a debit -- while the two rows that
   genuinely differ got no more emphasis than a coffee. Now exactly two are
   tinted: a refund that nets against your allowance, and committed spend that
   never touches it.                                                          */

export type Range = "all" | "week" | "month";

export default function SpendingTab({ g, txns, category, onCategory, onOpenTxn }: {
  g: GoalState;
  txns: Txn[];
  category: string | null;
  onCategory: (c: string | null) => void;
  onOpenTxn: (t: Txn) => void;
}) {
  const [q, setQ] = useState("");
  const [range, setRange] = useState<Range>("all");
  const [picker, setPicker] = useState(false);

  const effTo = addDays(g.today, g.days_left_in_week - 1);
  const effFrom = addDays(effTo, -(g.days_in_week - 1));
  const monthFrom = g.today.slice(0, 8) + "01";
  const monthTo = endOfMonth(g.today);

  const window = range === "week" ? { from: effFrom, to: effTo }
               : range === "month" ? { from: monthFrom, to: monthTo }
               : null;

  const needle = q.trim().toLowerCase();

  const shown = useMemo(() => txns.filter((t) => {
    if (category && t.category_name !== category) return false;
    if (window) {
      const d = istDate(t.occurred_at);
      if (d < window.from || d > window.to) return false;
    }
    if (needle) {
      const hay = ((t.note ?? "") + " " + (t.category_name ?? "")).toLowerCase();
      if (!hay.includes(needle)) return false;
    }
    return true;
  }), [txns, category, window?.from, window?.to, needle]);

  // The summary counts what counts: discretionary rows inside the goal horizon,
  // by the same rule v_discretionary_txn uses. A filtered view narrows it, so
  // the line always describes what is actually on screen.
  const disc = shown.filter((t) => t.counts_spend);
  const inHorizon = disc.filter((t) => {
    const d = istDate(t.occurred_at);
    return d >= g.start_date && d <= g.target_date;
  });
  const total = totalOf(inHorizon);

  // In the week view every day that has happened gets a header, empty ones
  // included: across seven rows a day with nothing logged is information. Days
  // still to come are not gaps in the data and are left out, and over the whole
  // horizon this would be ninety blank headers -- so the other ranges show only
  // what exists.
  const groups = useMemo(() => {
    const found = dayGroups(shown);
    if (range !== "week") return found;
    const byDate = new Map(found.map((d) => [d.date, d]));
    const out = [];
    const from = effTo < g.today ? effTo : g.today;
    for (let d = from; d >= effFrom; d = addDays(d, -1)) {
      out.push(byDate.get(d) ?? { date: d, items: [] });
    }
    return out;
  }, [shown, range, effFrom, effTo, g.today]);
  const truncated = txns.length >= TXN_LIMIT;

  // Categories for the picker, with each one's total across the whole horizon
  // so the sheet is useful rather than a bare list of names.
  const allCats = useMemo(
    () => categoriesOf(discretionaryRows(txns, g)).filter((c) => c.minor !== 0),
    [txns, g.start_date, g.target_date],
  );

  return (
    <>
      <div className="search">
        <Icon name="search" />
        <input
          type="search"
          value={q}
          onChange={(e) => setQ((e.target as HTMLInputElement).value)}
          placeholder="Search notes and categories"
          aria-label="Search transactions"
          enterKeyHint="search"
          autoCorrect="off"
          autoCapitalize="none"
        />
        {q && (
          <button type="button" className="clear" onClick={() => setQ("")}
                  aria-label="Clear search">
            <Icon name="close" />
          </button>
        )}
      </div>

      <div className="chiprow" role="group" aria-label="Filter transactions">
        <button type="button" className={"fchip" + (range === "all" ? " on" : "")}
                aria-pressed={range === "all"} onClick={() => setRange("all")}>All</button>
        <button type="button" className={"fchip" + (range === "week" ? " on" : "")}
                aria-pressed={range === "week"} onClick={() => setRange("week")}>This week</button>
        <button type="button" className={"fchip" + (range === "month" ? " on" : "")}
                aria-pressed={range === "month"} onClick={() => setRange("month")}>This month</button>
        <button type="button" className={"fchip" + (category ? " on" : "")}
                aria-pressed={!!category} onClick={() => setPicker(true)}>
          {category ?? "Category"} ⌄
        </button>
      </div>

      <p className="summaryline num">
        {inrExact(total)} discretionary{" "}
        {range === "all" ? `since ${dmy(g.start_date)}`
         : range === "week" ? "this week" : "this month"}
        {" · "}{shown.length} {shown.length === 1 ? "entry" : "entries"}
      </p>

      {truncated && (
        <p className="notice warn">
          Partial total. The ledger has outgrown one fetch, so everything older than
          the last {TXN_LIMIT} entries is missing from it.
        </p>
      )}

      {groups.length === 0 && (
        <p className="empty">
          {needle || category || range !== "all"
            ? "Nothing matches that."
            : "Nothing logged yet."}
        </p>
      )}

      {groups.map((day) => {
        // The day's net discretionary spend among the rows shown. A day whose
        // only entry is committed reads as a dash, which is correct: none of it
        // touched the allowance.
        const net = day.items.reduce(
          (a, t) => a + (t.counts_spend ? signedMinor(t) : 0), 0);
        return (
          <div key={day.date}>
            <h3 className="datehead">
              <span>{dayLabel(day.date, g.today)}</span>
              <span className="total num">{net === 0 ? "—" : inrExact(net)}</span>
            </h3>
            {day.items.map((t) => (
              <button key={t.id} type="button" className="txn" onClick={() => onOpenTxn(t)}>
                <Glyph name={t.category_name} discretionary={t.is_discretionary} />
                <span>
                  <span className="tname">
                    {t.note ?? t.category_name ?? "—"}
                    {/* "auto" only for debits, which are what post_due_commitments
                        actually writes. A linked credit is income logged by hand
                        through the Income sheet -- [0003] never auto-posts one -- so
                        calling it "auto" would claim a schedule that never ran. */}
                    {!t.is_discretionary && (
                      <em className="chip">{t.direction === "debit" ? "auto" : "linked"}</em>
                    )}
                  </span>
                  <span className="tmeta">{subtitle(t)}</span>
                </span>
                <span className={"tamt num " + tone(t)}>
                  {t.direction === "credit" ? "+" : ""}{inrExact(num(t.amount_minor))}
                </span>
              </button>
            ))}
          </div>
        );
      })}

      {picker && (
        <Sheet title="Category"
               subtitle={`Discretionary spend since ${dmy(g.start_date)}`}
               onClose={() => setPicker(false)}>
          <Card flush>
            <CategoryRows
              rows={[
                { key: "", name: "All categories", color: "var(--mark)", minor: 0 },
                ...allCats.map((c) => ({
                  key: c.name,
                  name: c.name,
                  color: catColor(c.name),
                  minor: c.minor,
                  pct: c.pct,
                  meta: `${c.n} ${c.n === 1 ? "entry" : "entries"}`,
                })),
              ].map((r) => (r.key === "" ? { ...r, trend: undefined } : r))}
              onPick={(key) => { onCategory(key || null); setPicker(false); }}
            />
          </Card>
        </Sheet>
      )}
    </>
  );
}

// The year is dropped for dates inside the current one. A 117-day horizon is
// entirely within one year, so printing it on every header was 40 repetitions
// of a constant.
function dayLabel(date: string, today: string): string {
  if (date === today) return `Today · ${weekday(date)} ${dm(date)}`;
  if (date === addDays(today, -1)) return `Yesterday · ${weekday(date)} ${dm(date)}`;
  const sameYear = date.slice(0, 4) === today.slice(0, 4);
  return `${weekday(date)} ${sameYear ? dm(date) : dmy(date)}`;
}

/* Direction first, commitment second, and that order matters [18 Sep 2026]. The
   old version returned "fixed" and stopped, so an auto-posted stipend -- a credit,
   and the clearest money-arriving row in the ledger -- rendered in the same grey as
   the rent. Commitment now only sets the weight [rule 3]. */
function tone(t: Txn): string {
  const dir = t.direction === "credit" ? "credit" : "debit";
  return t.is_discretionary ? dir : dir + " fixed";
}

/* Facts about the row, and no reasoning about them. It used to carry a clause
   explaining what the row does to the allowance -- "doesn't touch your
   allowance", "not a refund, so it doesn't net" -- which wrapped these rows onto
   a second line to say something the row's own tint already says and the detail
   sheet says properly. A feed is for scanning; the explanation is one tap away
   and belongs to the row you asked about, not to every row you scroll past. */
function subtitle(t: Txn): string {
  const bits = [istTime(t.occurred_at)];
  if (t.category_name && t.note) bits.push(t.category_name);
  const share = num(t.my_share_minor), amt = num(t.amount_minor);
  if (t.direction === "debit" && share !== amt) bits.push("your share " + inrExact(share));
  return bits.join(" · ");
}
