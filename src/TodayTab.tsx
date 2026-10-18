import { addDays, dm, dmy, inr, inrExact, istDate, num, weekday } from "./money";
import type { DriftRow, GoalState, Txn } from "./api";
import { signedMinor } from "./totals";
import { WeekStrip, type DayPoint } from "./Chart";
import { Card, Icon, SectionHead } from "./Bits";

/* Today.
   ──────────────────────────────────────────────────────────────────────────
   Leads with the one number that governs the next decision: what is left of
   today. The week sits immediately underneath as a strip, so both figures are
   above the fold and only the emphasis is being chosen.

   Below the strip are the two things you came to do. "Where it's going" and
   "Latest" used to sit here as doorways into the other tabs; they are gone,
   and what replaced them is the pair of actions the screen exists for. A
   doorway is only worth its height when the thing behind it cannot be reached
   another way, and both were duplicating a tab.

   The floating action button went with them. It hovered over every tab,
   including two where adding an expense is not the next thing anyone wants,
   and it covered the last row of the feed. One full-width button on the one
   screen that should offer it says the same thing louder.

   No arithmetic here is new. The per-day figure is the same division the old Goal tab
   did: what was left of the week when the day began, over the days still to
   come. The allowance itself comes from v_goal_state and is never recomputed. */

export default function TodayTab({ g, drift, txns, onAdd, onCredits, onOneOff,
                                   onCommitments, onIncome }: {
  g: GoalState;
  drift: DriftRow[];
  txns: Txn[];
  onAdd: () => void;
  onCredits: () => void;
  onOneOff: () => void;
  onCommitments: () => void;
  onIncome: () => void;
}) {
  const allowance = num(g.allowance_this_week_minor);
  const spentWeek = num(g.spent_this_week_minor);
  const remainingWeek = allowance - spentWeek;
  const daysLeft = g.days_left_in_week;

  // The week's effective span. Not always Mon–Sun: the first and last weeks of
  // the horizon are clipped, which is why days_in_week can be 6.
  const effTo = addDays(g.today, daysLeft - 1);
  const effFrom = addDays(effTo, -(g.days_in_week - 1));

  // counts_spend and signedMinor, not "debit only" -- summing debits alone made
  // these bars disagree with the week's own Spent figure the moment a refund
  // landed.
  const byDay = new Map<string, number>();
  for (const t of txns) {
    if (!t.counts_spend) continue;
    const d = istDate(t.occurred_at);
    if (d < effFrom || d > effTo) continue;
    byDay.set(d, (byDay.get(d) ?? 0) + signedMinor(t));
  }

  let spentBefore = 0;
  const points: DayPoint[] = [];
  for (let i = 0; i < g.days_in_week; i++) {
    const date = addDays(effFrom, i);
    const spend = byDay.get(date) ?? 0;
    points.push({
      date,
      spend,
      allowance: (allowance - spentBefore) / (g.days_in_week - i),
      isToday: date === g.today,
      isPast: date <= g.today,
    });
    spentBefore += spend;
  }

  const idx = points.findIndex((p) => p.isToday);
  const todayPoint = idx >= 0 ? points[idx] : null;
  // Fixed at the start of the day and spent down one-for-one. It used to be
  // remaining ÷ days left, which re-averaged the whole week on every log:
  // spend 100 with four days to go and the daily number fell by 25, quietly
  // moving tomorrow's budget as well as today's.
  const todayBudget = todayPoint ? todayPoint.allowance : 0;
  const todaySpent = todayPoint ? todayPoint.spend : 0;
  const overToday = todaySpent > todayBudget;
  const todayLeft = Math.max(0, todayBudget - todaySpent);
  const dialPct = todayBudget > 0
    ? Math.max(0, Math.min(100, (todaySpent / todayBudget) * 100))
    : 100;

  const tomorrow = idx >= 0 && idx + 1 < points.length ? points[idx + 1] : null;

  return (
    <>
      <section className={"dial" + (overToday ? " over" : "")}>
        {/* The approved gauge: a 330 x 215 viewBox, with a 16-unit stroke on both
            the arc and its track (set in styles.css). */}
        <svg viewBox="0 0 330 215" aria-hidden="true">
          <path className="track" d="M 38 177 A 135 135 0 1 1 292 177" pathLength={100} />
          {/* Not rendered at zero. A zero-length dash with a round cap paints a
              dot, and the dash pattern repeats at pathLength, so an untouched
              budget drew a blue dot at each end of the arc. */}
          {dialPct > 0 && (
            <path className="fill" d="M 38 177 A 135 135 0 1 1 292 177"
                  pathLength={100} strokeDasharray={`${dialPct} 100`} />
          )}
        </svg>
        <div className="dialmid">
          <span className="dialfig">{inr(todayLeft)}</span>
          <span className="diallabel">left today</span>
        </div>
      </section>
      <p className="dialfoot">
        <b className="num">{inrExact(todaySpent)}</b> spent of{" "}
        <b className="num">{inrExact(todayBudget > 0 ? todayBudget : 0)}</b>
      </p>

      <p className={"verdict" + (overToday ? " w" : "")}>
        <Verdict
          g={g} drift={drift} overToday={overToday}
          todaySpent={todaySpent} todayBudget={todayBudget}
          tomorrow={tomorrow}
        />
      </p>

      <SectionHead
        title="This week"
        aside={g.is_final_week
          ? `to ${dmy(g.target_date)}`
          : `${dm(effFrom)} – ${dm(effTo)}`}
      />
      <Card className="todayweek">
        <WeekStrip points={points} />
        {/* Spent and left as two labelled columns, with the allowance and its
            progress immediately below. Same three figures as before; nothing here
            is derived, and the allowance is still v_goal_state's. */}
        <div className="weekfigs">
          <div>
            <span className="value num">{inrExact(spentWeek)}</span>
            <span className="label">spent this week</span>
          </div>
          <div>
            <span className="value num">{inrExact(Math.abs(remainingWeek))}</span>
            <span className="label">
              {remainingWeek >= 0 ? "left this week" : "over this week"}
            </span>
          </div>
        </div>
        <div className="bar">
          <i className={remainingWeek < 0 ? "over" : ""}
             style={{ width: Math.max(0, Math.min(100, allowance > 0 ? (spentWeek / allowance) * 100 : 0)) + "%" }} />
        </div>
        <p className="sub">
          Weekly allowance <b className="num">{inrExact(allowance)}</b>
        </p>
        {remainingWeek < 0 && (
          <p className="sub">
            Later weeks absorb it. Nothing rolls into a penalty.
          </p>
        )}
      </Card>

      {/* Add expense first, because it is the thing that happens several times a
          day. The second button is the control that used to be buried in the
          account sheet as "Settle up with a friend" -- rare enough not to lead,
          common enough that hiding it behind an avatar was wrong.
          It was called Credits while everything in it was money arriving. Paying
          someone back is in it now [14 Sep 2026], so the name went back to what
          it does: two of the three options square a debt, in one direction or the
          other, and money in is the one that does not. */}
      {/* Direction, as colour [17 Sep 2026]. Add Expense spends, so it is crimson;
          Settle up is money coming back, so it is green. The button had the emerald
          the dial uses for "you are under", which painted spending as the good
          outcome -- the one thing on this screen that should never read as reward.
          The material still carries the rank [rule 6]; the hue only says which way
          the money goes. */}
      <button type="button" className="btn hero" onClick={onAdd}>
        <Icon name="plus" />
        Add Expense
      </button>
      <button type="button" className="btn glass in" onClick={onCredits}>
        Settle up
        <span className="pill">Splitwise</span>
      </button>

      {/* The two above are money you are moving right now. These three open a sheet
          to read before it offers anything to change, so they are one row of
          capsules rather than three more full-width bars.

          The one-off keeps its own control, and not because the screen had room
          [17 Sep 2026]. It lived as a toggle inside Add Expense, then as the first
          control inside Commitments, and was not found either time -- the second
          was two taps behind a word that is not the word in your head. What you are
          thinking having just booked a flight is "one-off", so that is what the
          capsule says, and it opens the form directly rather than the list the form
          sits in. Demoting it to a capsule is a change of rank, not of place: it is
          still on Today, still one tap, still called what it is.

          Commitments and Coming in also sit inside their own sheets as rows.
          One sheet each, one implementation, opened from two places -- which is
          navigation, not the two-write-paths problem the rest of this file keeps
          guarding against. */}
      <div className="quickrow">
        <button type="button" className="qbtn out" onClick={onOneOff}>
          Add a one-off
        </button>
        <button type="button" className="qbtn out" onClick={onCommitments}>
          Commitments
        </button>
        {/* "Coming in", not "What's coming in" [17 Sep 2026]. The longer label was
            the only one of the three that wrapped, which set the height of the whole
            row and left the other two capsules half empty. Nothing is lost by the
            shorter form -- the sheet it opens is titled Income and says the rest. */}
        <button type="button" className="qbtn in" onClick={onIncome}>
          Coming in
        </button>
      </div>

      {/* The Landing section lived here and said "on track to finish X clear of your
          target". Removed: the surplus it quoted is money already owed to bills that
          fall days after the goal date, so "clear" was the wrong word for all of it.
          Plan does not carry it either -- the whole figure is off the screen, not
          moved. v_goal_projection still computes it; see CLAUDE.md, "The landing
          projection". Do not reinstate it here.                                  */}
    </>
  );
}

/* The sentence that comes before the numbers.
   Priority is actionability: if today is already over, say what happens next,
   because that is the thing the reader can still change. Otherwise report the
   position against the plan. Never praise, never scold -- the model treats an
   overspent week as self-correcting and the interface should not invent a
   judgment the maths declines to make. */
function Verdict({ g, drift, overToday, todaySpent, todayBudget, tomorrow }: {
  g: GoalState;
  drift: DriftRow[];
  overToday: boolean;
  todaySpent: number;
  todayBudget: number;
  tomorrow: DayPoint | null;
}) {
  if (overToday && tomorrow && tomorrow.allowance > 0) {
    return (
      <>
        Over by <b className="up num">{inr(todaySpent - todayBudget)}</b> today.{" "}
        {weekday(tomorrow.date)} onward absorbs it — tomorrow starts at{" "}
        <b className="up num">{inr(tomorrow.allowance)}</b> instead of{" "}
        <span className="num">{inr(todayBudget)}</span>.
      </>
    );
  }
  // Once the week is spent past its allowance the per-day division goes
  // negative, and "tomorrow starts at −₹646" is arithmetically correct and
  // useless. Say what actually happens instead.
  if (overToday && tomorrow) {
    return (
      <>
        Over by <b className="up num">{inr(todaySpent - todayBudget)}</b> today, and
        the rest of the week is spoken for. Next week's allowance absorbs the
        difference — the goal does not move.
      </>
    );
  }
  if (overToday) {
    return (
      <>
        Over by <b className="up num">{inr(todaySpent - todayBudget)}</b> today, on the
        last day of the week. Next week's allowance absorbs it.
      </>
    );
  }

  const elapsed = drift.filter((w) => w.is_elapsed);
  if (elapsed.length === 0) {
    return (
      <>
        Your first week is still running. Pace starts once it closes on{" "}
        {weekday(addDays(g.week_start, 6))}.
      </>
    );
  }

  const cushion = -num(g.cumulative_drift_minor);
  const recent = elapsed.slice(-4);
  const under = recent.filter((w) => num(w.week_delta_minor) <= 0).length;

  if (cushion === 0) {
    return <>Exactly on your baseline across {elapsed.length === 1 ? "the first week" : `${elapsed.length} weeks`}.</>;
  }
  if (cushion > 0) {
    return (
      <>
        Comfortable. You've come in under your baseline{" "}
        <b>{under} of the last {recent.length}</b>{" "}
        {recent.length === 1 ? "week" : "weeks"}.
      </>
    );
  }
  return (
    <>
      You're <b className="up num">{inr(-cushion)}</b> behind plan. Every week
      from here is trimmed a little to bring it back.
    </>
  );
}
