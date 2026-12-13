import { addDays, inr, istDate, num } from "./money";
import type { SpendForecast, Txn, WeekAhead } from "./api";
import { signedMinor } from "./totals";
import { WeekStrip, type DayPoint } from "./Chart";
import { Icon, SectionHead } from "./Bits";

/* Today.
   ──────────────────────────────────────────────────────────────────────────
   One question: how much of a usual week is left. The usual week, what has been
   spent and what is left are all v_spend_forecast's [0043]; nothing here recomputes
   them, so this screen and the view can never disagree.

   No balance appears here. Balances live in the wallet on Insights, behind a
   gesture, because this is the screen that is open when someone is looking.

   The week block is the one place a colour states something other than which way
   money moved: its fill is the week itself -- green with plenty left, sky blue past
   half, orange nearly gone, red over. The health bar under the figure is the usual
   week cut into seven days' shares, so "about a day and a half left" reads as a
   segment and a half without any arithmetic.                                   */

export default function TodayTab({ f, ahead, txns, today, onAdd, onSettle, onOneOff,
                                   onCommitments, onIncome }: {
  f: SpendForecast;
  ahead: WeekAhead | null;
  txns: Txn[];
  today: string;
  onAdd: () => void;
  onSettle: () => void;
  onOneOff: () => void;
  onCommitments: () => void;
  onIncome: () => void;
}) {
  // Null only before the first week completes, with nothing carried.
  const usual = f.weekly_minor === null ? 0 : num(f.weekly_minor);
  const spent = num(f.spent_this_week_minor);
  const left = f.left_this_week_minor === null ? 0 : num(f.left_this_week_minor);
  const share = usual > 0 ? Math.max(0, Math.min(1, left / usual)) : 0;
  const over = usual > 0 && left < 0;

  const fill = usual === 0 ? "f-blue"
    : over ? "f-out"
    : share > 0.5 ? "f-good"
    : share > 0.2 ? "f-sky"
    : "f-orange";

  // counts_spend and signedMinor, the same rule the view sums, so the bars add up
  // to the week's own Spent figure even when a refund lands.
  const byDay = new Map<string, number>();
  const weekEnd = addDays(f.week_start, 6);
  for (const t of txns) {
    if (!t.counts_spend) continue;
    const d = istDate(t.occurred_at);
    if (d < f.week_start || d > weekEnd) continue;
    byDay.set(d, (byDay.get(d) ?? 0) + signedMinor(t));
  }
  // Each day's limit is what was left of the usual week that morning, shared over
  // the days still to come, that one included [8 Nov 2026]. So it moves: a heavy
  // Tuesday lowers Wednesday's line, a quiet one raises it. Never below zero.
  //
  // Today and every day after it read the SAME line [10 Nov 2026]: what was left
  // this morning ÷ the days left, today included. Spend ₹90 on Monday out of ₹4,090
  // and on Tuesday, Tuesday to Sunday each read 4,000 ÷ 6. Today's own spending is
  // shared out only once today is over, so Wednesday's line moves on Wednesday.
  // Until 9 Nov later days divided by the days left from their own date (7 − i),
  // so Saturday read ÷ 2 and Sunday ÷ 1; then for a day they took today's spend at
  // once and assumed nothing more today, so Wednesday showed more than Tuesday.
  const lineFor = (left: number, days: number) =>
    usual > 0 && days > 0 ? Math.max(0, Math.round(left / days)) : 0;
  const todayIdx = Array.from({ length: 7 }, (_, i) => addDays(f.week_start, i)).indexOf(today);
  let before = 0;
  let todayLine = 0;
  const points: DayPoint[] = Array.from({ length: 7 }, (_, i) => {
    const date = addDays(f.week_start, i);
    const spend = byDay.get(date) ?? 0;
    const limit = todayIdx >= 0 && i > todayIdx ? todayLine : lineFor(usual - before, 7 - i);
    if (i === todayIdx) todayLine = limit;
    before += spend;
    return { date, spend, limit, isToday: date === today, isPast: date <= today };
  });
  const todayPoint = points.find((p) => p.isToday);
  const todayLimit = todayPoint?.limit ?? 0;
  // What is left of today's own line [9 Nov 2026], negative past it.
  const todayLeft = todayLimit - (todayPoint?.spend ?? 0);

  return (
    <>
      <section className={"weekblock blk " + fill}>
        {usual === 0 ? (
          <>
            <p className="wlab">Spent this week</p>
            <p className="wfig">{inr(spent)}</p>
            <p className="wnote">Your usual week shows once a full week is logged.</p>
          </>
        ) : (
          <>
            <p className="wlab">{over ? "Over your usual week by" : "Left this week"}</p>
            <p className="wfig">{inr(Math.abs(left))}</p>
            <HealthBar share={share} />
            <p className="wnote">
              {over ? `A usual week is ${inr(usual)}`
                : todayLeft >= 0 ? `${inr(todayLimit)} for today · ${inr(todayLeft)} left`
                : `${inr(todayLimit)} for today · ${inr(-todayLeft)} over`}
            </p>
          </>
        )}
      </section>

      <WeekStrip points={points} />

      {/* Add expense first: it happens several times a day, so it sits above the
          fold, directly under the week it changes. Mirchi, because it is money
          leaving -- the one control here that must never look like reward. */}
      <div className="actions">
        <button type="button" className="btn hero" onClick={onAdd}>
          <Icon name="plus" />
          Add expense
        </button>
        {/* Paired by direction [8 Nov 2026], by request: money squared or arriving in
            green, money committed to leaving in a softer red than Add expense. */}
        <div className="quickrow">
          <button type="button" className="qbtn blk press f-good" onClick={onSettle}>Settle up</button>
          <button type="button" className="qbtn blk press f-good" onClick={onIncome}>Coming in</button>
          <button type="button" className="qbtn blk press f-rose" onClick={onOneOff}>Add a one-off</button>
          <button type="button" className="qbtn blk press f-rose" onClick={onCommitments}>Commitments</button>
        </div>
      </div>

      <SectionHead title="This week" />
      <div className="tiles">
        <div className="tile blk f-blue">
          <span className="tk">Spent so far</span>
          <span className="tv">{inr(spent)}</span>
        </div>
        <div className="tile blk f-plain">
          <span className="tk">Usual week</span>
          <span className="tv">{inr(usual)}</span>
        </div>
        <div className={"tile blk " + (ahead && ahead.bills_minor > 0 ? "f-out" : "f-plain")}>
          <span className="tk">Bills by Sunday</span>
          <span className="tv">{ahead ? inr(ahead.bills_minor) : "—"}</span>
        </div>
        <div className={"tile blk " + (ahead && ahead.income_minor > 0 ? "f-good" : "f-plain")}>
          <span className="tk">Coming in by Sunday</span>
          <span className="tv">{ahead ? inr(ahead.income_minor) : "—"}</span>
        </div>
      </div>
    </>
  );
}

/* Seven segments, one per day's share of a usual week, filled left to right for
   what is left. The partial segment is cut exactly where the money runs out. */
function HealthBar({ share }: { share: number }) {
  const days = share * 7;
  return (
    <div className="hp" role="img"
         aria-label={`About ${days.toFixed(1)} days of a usual week left`}>
      {Array.from({ length: 7 }, (_, i) => {
        const part = Math.max(0, Math.min(1, days - i));
        return <i key={i}>{part > 0 && <b style={{ width: `${part * 100}%` }} />}</i>;
      })}
    </div>
  );
}
