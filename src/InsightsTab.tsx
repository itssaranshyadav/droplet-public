import { useMemo, useState } from "react";
import { endOfMonth, inr, istDate, monthName, num } from "./money";
import { TXN_LIMIT, type MonthRow, type SpendForecast, type SpendWeek, type Txn } from "./api";
import {
  committedTotal, discretionaryRows, signedMinor, sinceWindow, totalOf,
} from "./totals";
import { WeekBars } from "./Chart";
import Ahead, { type AheadData } from "./Ahead";
import { Card, CategoryRows, Icon, SectionHead, Spectrum } from "./Bits";

/* Insights.
   ──────────────────────────────────────────────────────────────────────────
   No balance appears here either: the wallet sits above this screen, hidden until
   it is pulled down [0043]. What is here is how the spending has gone.

   The one question first -- what will the bank hold on a date you pick -- because it is
   the only thing on this screen you might arrive wanting. Then three readings of the
   same ledger under one control, then the ledger itself (Home draws
   it below this).

   The goal's path came off with the goal. There is no target for a line to run
   toward, and the weekly bars against the usual week say what the path used to.  */

export type Grain = "week" | "month" | "split";

export default function InsightsTab({ f, weeks, txns, months, since, loadAhead,
                                     onStartFresh, onBills, netWorthNow, initialGrain = "week" }: {
  f: SpendForecast;
  weeks: SpendWeek[];
  txns: Txn[];
  months: MonthRow[];
  // When tracking began: the spending account's opening date.
  since: string;
  loadAhead: (onDate: string) => Promise<AheadData>;
  onStartFresh: () => void;
  onBills: () => void;
  netWorthNow: number | null;
  // Only the dev harness passes this, so a screenshot and the accessibility sweep can
  // reach the month view without a synthetic tap.
  initialGrain?: Grain;
}) {
  const [grain, setGrain] = useState<Grain>(initialGrain);

  const usual = f.weekly_minor === null ? 0 : num(f.weekly_minor);
  const win = sinceWindow(since);
  const disc = useMemo(() => discretionaryRows(txns, win), [txns, since]);
  const logged = totalOf(disc);
  const committed = useMemo(() => committedTotal(txns, win), [txns, since]);
  const truncated = txns.length >= TXN_LIMIT;

  const month = useMonth(f.today, since, months, txns, truncated);

  return (
    <>
      {/* A card, not a sheet [8 Nov 2026]; open on 20 Dec, figure showing [15 Nov 2026]. */}
      <Ahead load={loadAhead} onBills={onBills} netWorthNow={netWorthNow} />

      <div className="seg period" role="group" aria-label="Period">
        <button type="button" className={grain === "week" ? "on" : ""}
                aria-pressed={grain === "week"} onClick={() => setGrain("week")}>Weeks</button>
        <button type="button" className={grain === "month" ? "on" : ""}
                aria-pressed={grain === "month"} onClick={() => setGrain("month")}>Months</button>
        <button type="button" className={grain === "split" ? "on" : ""}
                aria-pressed={grain === "split"} onClick={() => setGrain("split")}>Yours vs bills</button>
      </div>

      {grain === "week" && (
        <>
          <SectionHead title="Week by week" />
          <Card>
            {usual === 0 && <p className="lede">Your usual week shows once a full week is logged.</p>}
            <WeekBars weeks={weeks} usual={usual} />
            <button type="button" className="disclose" onClick={onStartFresh}>
              <span>Start fresh</span>
              <Icon name="right" />
            </button>
          </Card>
        </>
      )}

      {grain === "month" && !month && (
        <Card>
          <p className="lede">Nothing to compare yet. A month view needs a calendar month you've tracked.</p>
        </Card>
      )}

      {grain === "month" && month && (
        <>
          <SectionHead title="Month by month" aside={monthName(month.thisMonth)} />
          <Card>
            {month.likeForLike !== null && (
              <p className="lede">
                <b className={month.likeForLike <= 0 ? "in num" : "out num"}>
                  {inr(Math.abs(month.likeForLike))}
                </b>{" "}
                {month.likeForLike <= 0 ? "less" : "more"} than {monthName(month.prevMonth!)} by now
              </p>
            )}
            <div className="trackrow">
              <p className="lab">
                <span>{monthName(month.thisMonth)}{" "}
                  <span className="muted">
                    {month.thisDays} {month.thisDays === 1 ? "day" : "days"}
                  </span>
                </span>
                <span className="num">{inr(month.thisTotal)}</span>
              </p>
              <div className="bar tall"><i style={{ width: month.thisPct + "%" }} /></div>
            </div>
            {month.prevMonth && (
              <div className="trackrow">
                <p className="lab">
                  <span>{monthName(month.prevMonth)}{" "}
                    <span className="muted">{month.prevDays} days</span>
                  </span>
                  <span className="num">{inr(month.prevTotal)}</span>
                </p>
                <div className="bar tall"><i className="quiet" style={{ width: month.prevPct + "%" }} /></div>
              </div>
            )}
          </Card>
        </>
      )}

      {grain === "split" && (
        <>
          <SectionHead title="Yours vs bills" />
          <Card>
            <Spectrum tall parts={[
              { key: "d", minor: Math.max(0, logged), color: "var(--blue)" },
              { key: "c", minor: Math.max(0, committed), color: "var(--c-fixed)" },
            ]} />
            <CategoryRows rows={splitRows(logged, committed)} />
            {truncated && (
              <p className="notice warn">
                Partial totals: the ledger has outgrown one fetch of {TXN_LIMIT} rows.
              </p>
            )}
          </Card>
        </>
      )}

    </>
  );
}

function splitRows(logged: number, committed: number) {
  const total = logged + committed;
  const pc = (v: number) => (total > 0 ? Math.round((v / total) * 100) : 0);
  const d = pc(logged);
  return [
    { key: "d", name: "Yours to decide", color: "var(--blue)", minor: logged, pct: d },
    {
      key: "c", name: "Bills and one-offs", color: "var(--c-fixed)", minor: committed,
      pct: total > 0 ? 100 - d : 0,
    },
  ];
}

/* ── month comparison ─────────────────────────────────────────────────────
   Bars come from v_discretionary_monthly, which is whole-month and never clipped.
   The like-for-like sentence needs last month cut at the same day, so it is computed
   from the ledger with counts_spend, and suppressed where it would lie: a previous
   month not fully tracked, and a truncated fetch. */

function useMonth(today: string, since: string, months: MonthRow[], txns: Txn[],
                  truncated: boolean) {
  return useMemo(() => {
    if (months.length === 0) return null;
    const thisMonth = today.slice(0, 8) + "01";
    const row = months.find((m) => m.month.slice(0, 10) === thisMonth);
    if (!row) return null;

    // Days of the month tracked, not days of the month elapsed.
    const opened = since >= thisMonth;
    const dayOfMonth = Number(today.slice(8, 10));
    const thisDays = opened ? dayOfMonth - Number(since.slice(8, 10)) + 1 : dayOfMonth;
    const thisTotal = num(row.spend_minor);

    const prevMonth = prevMonthStart(thisMonth);
    const prevRow = months.find((m) => m.month.slice(0, 10) === prevMonth);
    const prevTotal = prevRow ? num(prevRow.spend_minor) : 0;
    const partial = prevMonth < since.slice(0, 8) + "01" ? false : since > prevMonth;

    const prevDays = prevRow
      ? (partial
          ? Number(endOfMonth(prevMonth).slice(8, 10)) - Number(since.slice(8, 10)) + 1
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
  }, [months, txns, today, since, truncated]);
}

function prevMonthStart(iso: string): string {
  const [y, m] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, 1)).toISOString().slice(0, 10);
}
