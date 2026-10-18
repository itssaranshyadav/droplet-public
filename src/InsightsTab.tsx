import { useMemo, useState } from "react";
import {
  dmy, endOfMonth, inr, inrExact, istDate, monthName, num,
} from "./money";
import { TXN_LIMIT, type DriftRow, type GoalProjection, type GoalState, type MonthRow,
         type NetWorth, type Reconciliation, type SplitwisePosition, type Txn }
  from "./api";
import {
  MOVER_MIN_MINOR, categoryMovers, committedTotal, discretionaryRows, moverWindows,
  signedMinor, totalOf,
} from "./totals";
import { PathChart, WeekBars } from "./Chart";
import { Card, CategoryRows, Icon, SectionHead, Spectrum, catColor } from "./Bits";
import Sheet from "./Sheet";
import Position from "./Position";

/* Insights.
   ──────────────────────────────────────────────────────────────────────────
   Every module leads with a sentence and puts the chart underneath it as
   evidence. The old screens did the opposite: a figure with a label naming the
   mechanism that produced it ("Pool used 2%"), and the reader left to work out
   what it meant.

   The path leads and stays put: it is the only thing here that answers "am I
   going to make it", and it belongs to no period. Everything else sits under
   one segmented control rather than stacking -- week-by-week, month-by-month
   and yours-vs-committed are three readings of the same ledger, and reading
   all three at once is what made this tab a scroll.

   "Where it goes" and "Your pace" came off. The pace figure is a restatement of
   the path's own slope against the baseline, and the category breakdown is one
   tap away in the feed's category filter, which can also show the rows behind
   any total -- something the ring here never could.                          */

export type Grain = "week" | "month" | "split";

export default function InsightsTab({ g, drift, txns, proj, months, onCategory,
                                     nw, sw, rec, onSaved,
                                     initialGrain = "week" }: {
  g: GoalState;
  drift: DriftRow[];
  txns: Txn[];
  proj: GoalProjection | null;
  months: MonthRow[];
  // Picking a mover filters the ledger, which is the rest of this same tab now.
  onCategory: (c: string | null) => void;
  // Passed straight through to the Position block at the foot of this screen.
  nw: NetWorth | null;
  sw: SplitwisePosition | null;
  rec: Reconciliation | null;
  onSaved: () => void;
  // Only the dev harness passes this, so a screenshot and the accessibility
  // sweep can reach the month view without a synthetic tap.
  initialGrain?: Grain;
}) {
  const [why, setWhy] = useState<null | "path" | "split">(null);
  const [grain, setGrain] = useState<Grain>(initialGrain);

  const cushion = -num(g.cumulative_drift_minor);
  const elapsed = drift.filter((w) => w.is_elapsed);
  // Weeks that have not started would each plot zero against a full baseline --
  // seventeen identical "under by the whole baseline" bars, which is noise.
  const started = drift.filter((w) => w.week_start <= g.today);

  const disc = useMemo(() => discretionaryRows(txns, g), [txns, g.start_date, g.target_date]);
  const logged = totalOf(disc);
  const committed = useMemo(() => committedTotal(txns, g), [txns, g.start_date, g.target_date]);
  const truncated = txns.length >= TXN_LIMIT;

  const baseDaily = proj ? num(proj.baseline_daily_minor) : 0;

  const month = useMonth(g, months, txns, truncated);
  const movers = useMovers(g, txns);

  return (
    <>
      {/* Order set 17 Sep 2026: where you stand, then how you got here, then the
          week, then why this week's figure differs from the baseline, then whose
          money it was. Position leads because it is the only block that answers a
          question you might have arrived with. */}
      <Position g={g} nw={nw} sw={sw} rec={rec} proj={proj} onSaved={onSaved} />

      <SectionHead
        title="The path"
        aside={proj ? `Week ${proj.elapsed_weeks + 1} of ${Math.ceil(proj.horizon_days / 7)}` : undefined}
      />
      <Card>
        {elapsed.length === 0 ? (
          <p className="lede">
            Nothing to plot yet. The path starts once your first week closes — a
            week still running contributes nothing to drift.
          </p>
        ) : (
          <>
            <p className="lede">
              You're <b className={cushion >= 0 ? "ok" : "up"}>{inr(Math.abs(cushion))}</b>{" "}
              {cushion >= 0 ? "ahead of" : "behind"} plan
              {baseDaily > 0 && Math.abs(cushion) >= baseDaily && (
                <> — about <b>{daysWord(Math.abs(cushion) / baseDaily)}</b> of spending
                  {cushion >= 0 ? " banked" : " to make up"}</>
              )}.
            </p>
            <PathChart rows={drift} today={g.today} />
            <button type="button" className="disclose" onClick={() => setWhy("path")}>
              <span>What the dashed line is</span>
              <span aria-hidden="true"><Icon name="right" /></span>
            </button>
          </>
        )}
      </Card>

      <div className="segmented period" role="group" aria-label="Period">
        <button type="button" className={grain === "week" ? "on" : ""}
                aria-pressed={grain === "week"}
                onClick={() => setGrain("week")}>Week by Week</button>
        <button type="button" className={grain === "month" ? "on" : ""}
                aria-pressed={grain === "month"}
                onClick={() => setGrain("month")}>Month by Month</button>
        <button type="button" className={grain === "split" ? "on" : ""}
                aria-pressed={grain === "split"}
                onClick={() => setGrain("split")}>Yours vs Committed</button>
      </div>

      {grain === "week" && (
        <>
          <SectionHead title="Week by week" />
          {/* No caption. The chart labels its own axis and every bar is
              tap-to-select, so the sentence under it was describing what the
              picture already showed. */}
          <Card>
            <WeekBars rows={started} />
          </Card>
        </>
      )}

      {grain === "month" && !month && (
        <Card>
          <p className="lede">
            Nothing to compare yet. A month view needs a calendar month the goal has
            covered.
          </p>
        </Card>
      )}

      {grain === "month" && month && (
        <>
          <SectionHead title="Month by month" aside={monthName(month.thisMonth)} />
          <Card>
            <p className="lede">
              <b className="num">{inr(month.thisTotal)}</b> so far in{" "}
              {monthName(month.thisMonth)}
              {month.opened
                ? <>, since the goal opened on the {Number(g.start_date.slice(8, 10))}th</>
                : <>, over {month.thisDays} {month.thisDays === 1 ? "day" : "days"}</>}
              {month.likeForLike !== null && (
                <>
                  {" — "}
                  <b className={month.likeForLike <= 0 ? "ok num" : "up num"}>
                    {inr(Math.abs(month.likeForLike))}
                  </b>{" "}
                  {month.likeForLike <= 0 ? "less" : "more"} than{" "}
                  {monthName(month.prevMonth!)} at the same point
                </>
              )}.
            </p>
            <div className="trackrow">
              <p className="lab">
                <span>{monthName(month.thisMonth)}{" "}
                  <span className="muted">
                    · {month.thisDays} {month.thisDays === 1 ? "day" : "days"}
                    {month.opened ? " of the goal" : ""}
                  </span>
                </span>
                <span className="num">{inr(month.thisTotal)}</span>
              </p>
              <div className="bar tall"><i style={{ width: month.thisPct + "%" }} /></div>
            </div>
            {month.prevMonth && (
              <div className="trackrow">
                <p className="lab">
                  <span>
                    {monthName(month.prevMonth)}{" "}
                    <span className="muted">· {month.prevDays} days</span>
                  </span>
                  <span className="num">{inr(month.prevTotal)}</span>
                </p>
                <div className="bar tall"><i className="quiet" style={{ width: month.prevPct + "%" }} /></div>
              </div>
            )}
            {month.partial && (
              <p className="sub">
                {monthName(month.prevMonth!)} is a part month: the goal opened{" "}
                {dmy(g.start_date)}. Like-for-like starts with{" "}
                {monthName(endOfMonth(g.start_date).slice(0, 8) + "01")
                  === monthName(month.prevMonth!) ? "the month after" : "a full month"}.
              </p>
            )}
          </Card>
        </>
      )}

      {grain === "split" && (
        <>
          <SectionHead title="Yours vs committed" />
          <Card>
            <p className="lede">
              {committed === 0
                ? <>All <b className="ok num">{inr(logged)}</b> that has left your account
                    so far was yours to decide — nothing committed has posted yet.</>
                : <>Of the <b className="num">{inr(logged + committed)}</b> that left your
                    account, <b className="ok num">{inr(logged)}</b> was yours to decide.</>}
            </p>
            <Spectrum tall parts={[
              { key: "d", minor: Math.max(0, logged), color: "var(--accent)" },
              { key: "c", minor: Math.max(0, committed), color: "var(--c-fixed)" },
            ]} />
            <CategoryRows rows={splitRows(logged, committed)} />
            <button type="button" className="disclose" onClick={() => setWhy("split")}
                    aria-expanded={false}>
              <span>Why committed spend is shown separately</span>
              <span aria-hidden="true">›</span>
            </button>
            {truncated && (
              <p className="notice warn">
                Partial totals: the ledger has outgrown one fetch of {TXN_LIMIT} rows.
              </p>
            )}
          </Card>
        </>
      )}

      {movers.length > 0 && (
        <>
          <SectionHead title="Biggest movers" aside="Last 30 days" />
          <Card>
            <CategoryRows
              onPick={onCategory}
              rows={movers.map((m) => ({
                key: m.name,
                name: m.name,
                color: catColor(m.name),
                minor: m.delta,
                meta: m.prev === 0
                  ? "nothing in the 30 days before"
                  : `was ${inrExact(m.prev)}`,
                trend: {
                  text: (m.delta > 0 ? "+" : "−") + inr(Math.abs(m.delta)),
                  tone: m.delta > 0 ? "up" as const : "ok" as const,
                },
              }))}
            />
            <p className="sub">
              Against the 30 days before, both windows ending yesterday. Only moves
              above {inr(MOVER_MIN_MINOR)} are listed.
            </p>
          </Card>
        </>
      )}



      {why === "path" && (
        <Sheet title="The dashed line" onClose={() => setWhy(null)}>
          <p className="foot">
            Not a forecast. Every remaining weekly allowance summed collapses to{" "}
            <em>baseline × remaining days ÷ 7 − drift</em> — so spend exactly your
            allowance each week from here and the cushion reaches zero on{" "}
            {dmy(g.target_date)}, the target date exactly.
          </p>
          <p className="foot">
            That is the mechanism. Underspending does not sit in a separate pot; it
            raises every later allowance until it is gone. Overspending, in reverse.
          </p>
          <p className="foot">
            Closed weeks only. A week still running contributes nothing to drift, and
            drawing it would show a cliff that has not happened.
          </p>
        </Sheet>
      )}

      {why === "split" && (
        <Sheet title="Committed spend" onClose={() => setWhy(null)}>
          <p className="foot">
            Rent, the dinner plan, subscriptions, recharges and the flight post
            themselves on their due dates. Their money came off before the baseline
            was worked out, so letting them consume the allowance too would charge
            you twice.
          </p>
          <p className="foot">
            Which side a row falls on is its link columns, never its category. Travel
            holds both the committed flight and a discretionary weekend trip — one
            category, two colours here.
          </p>
        </Sheet>
      )}
    </>
  );
}

function splitRows(logged: number, committed: number) {
  const total = logged + committed;
  const pc = (v: number) => (total > 0 ? Math.round((v / total) * 100) : 0);
  const d = pc(logged);
  return [
    { key: "d", name: "Discretionary", color: "var(--accent)", minor: logged, pct: d },
    {
      key: "c", name: "Committed", color: "var(--c-fixed)", minor: committed,
      pct: total > 0 ? 100 - d : 0,
      meta: "never touches your allowance",
    },
  ];
}

function daysWord(n: number): string {
  const r = Math.round(n);
  if (r <= 1) return "a day";
  if (r === 2) return "two days";
  if (r === 3) return "three days";
  return `${r} days`;
}

/* ── month comparison ─────────────────────────────────────────────────────
   Bars come from v_discretionary_monthly, which is whole-month and not
   horizon-clipped -- that is exactly why it can answer a calendar question the
   goal-scoped views cannot.

   The like-for-like sentence cannot come from that view, because it needs last
   month clipped to the same day of the month. It is computed from the ledger
   using counts_spend, the same flag the view uses, and is suppressed in the two
   cases where it would lie: when the previous month is not fully inside the
   goal, and when the fetch was truncated so the ledger is not the whole story. */

function useMonth(g: GoalState, months: MonthRow[], txns: Txn[], truncated: boolean) {
  return useMemo(() => {
    if (months.length === 0) return null;
    const thisMonth = g.today.slice(0, 8) + "01";
    const row = months.find((m) => m.month.slice(0, 10) === thisMonth);
    if (!row) return null;

    // Days of the month the GOAL has covered, not days of the month elapsed.
    // On day 3 of a goal opened on the 25th, "over 27 days" divides a three-day
    // total by a month and makes the rate look nine times better than it is.
    const opened = g.start_date >= thisMonth;
    const dayOfMonth = Number(g.today.slice(8, 10));
    const thisDays = opened
      ? dayOfMonth - Number(g.start_date.slice(8, 10)) + 1
      : dayOfMonth;
    const thisTotal = num(row.spend_minor);

    const prevMonth = prevMonthStart(thisMonth);
    const prevRow = months.find((m) => m.month.slice(0, 10) === prevMonth);
    const prevTotal = prevRow ? num(prevRow.spend_minor) : 0;
    const partial = prevMonth < g.start_date.slice(0, 8) + "01"
      ? false
      : g.start_date > prevMonth;

    const prevDays = prevRow
      ? (partial
          ? Number(endOfMonth(prevMonth).slice(8, 10)) - Number(g.start_date.slice(8, 10)) + 1
          : Number(endOfMonth(prevMonth).slice(8, 10)))
      : 0;

    let likeForLike: number | null = null;
    if (prevRow && !partial && !truncated) {
      const to = prevMonth.slice(0, 8) + String(
        Math.min(dayOfMonth, Number(endOfMonth(prevMonth).slice(8, 10)))).padStart(2, "0");
      let same = 0;
      for (const t of txns) {
        if (!t.counts_spend) continue;
        const d = istDate(t.occurred_at);
        if (d >= prevMonth && d <= to) same += signedMinor(t);
      }
      likeForLike = thisTotal - same;
    }

    const scale = Math.max(thisTotal, prevTotal, 1);
    return {
      thisMonth, thisTotal, thisDays, opened,
      prevMonth: prevRow ? prevMonth : null, prevTotal, prevDays,
      thisPct: (thisTotal / scale) * 100,
      prevPct: (prevTotal / scale) * 100,
      partial: partial && !!prevRow,
      likeForLike,
    };
  }, [months, txns, g.today, g.start_date, truncated]);
}

function prevMonthStart(iso: string): string {
  const [y, m] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
}

function useMovers(g: GoalState, txns: Txn[]) {
  return useMemo(() => {
    const w = moverWindows(g.start_date, g.today);
    // Fewer than a fortnight of history in the earlier window and every
    // category reads as "new", which is an artefact of the goal's age rather
    // than anything about spending.
    if (!w || w.prevDays < 14) return [];
    return categoryMovers(txns, w.a, w.b).slice(0, 3);
  }, [txns, g.start_date, g.today]);
}
