import { useState } from "react";
import { num, inrExact, dm, weekday } from "./money";
import type { DriftRow } from "./api";

/* Charts.
   ──────────────────────────────────────────────────────────────────────────
   Every one of these is tap-to-select, not hover. The versions these replace
   bound onMouseEnter/onMouseLeave, so on the iPhone this app is built for the
   detail layer was at best an accidental tap with no way to dismiss it -- and
   the exact figures (a week's baseline, a day's allowance) lived nowhere else.

   Selection persists until you tap the same band again. The readout sits below
   the plot at a fixed minimum height, so selecting does not reflow the page.

   None of the plot geometry is a data source: the charts are role="img" with a
   summary label, and every figure they show is also reachable as text.        */

// Axis ticks only. Rounds to something readable; the exact value lives in the
// readout. The sign is part of the label -- Math.abs alone printed a -500.00
// gridline as "₹500", so an axis that crossed zero read as if it never did.
function short(minor: number): string {
  const sign = minor < 0 ? "−" : "";
  const r = Math.abs(minor) / 100;
  if (r >= 1000) {
    const k = (r / 1000).toFixed(r >= 10000 ? 0 : 1).replace(/\.0$/, "");
    return sign + "₹" + k + "k";
  }
  return sign + "₹" + Math.round(r);
}

// A pill: rounded at both ends, because each bar now grows inside a rounded well
// (see .well) rather than off an axis line, and a square foot would poke out of the
// well's rounded corners.
function columnPath(x: number, y: number, w: number, h: number, r = 6): string {
  const rr = Math.min(r, w / 2, h / 2);
  if (h <= 0.5) return "";
  return `M${x} ${y + rr} Q${x} ${y} ${x + rr} ${y} L${x + w - rr} ${y} Q${x + w} ${y} ${x + w} ${y + rr} L${x + w} ${y + h - rr} Q${x + w} ${y + h} ${x + w - rr} ${y + h} L${x + rr} ${y + h} Q${x} ${y + h} ${x} ${y + h - rr} Z`;
}

const W = 340, H = 138;
const PAD = { l: 34, r: 8, t: 14, b: 26 };
const PW = W - PAD.l - PAD.r;
const PH = H - PAD.t - PAD.b;

/* ── the path ─────────────────────────────────────────────────────────────
   Cumulative cushion across the whole horizon: v_goal_drift's own
   cumulative_drift_minor, sign-flipped so that up means ahead. Elapsed weeks
   only [FIX-10] -- an unelapsed week contributes nothing to drift, and
   plotting one would show a cliff that has not happened.

   The dashed continuation is not a forecast. Summing every remaining weekly
   allowance collapses to  baseline × remaining_days / 7 − drift,  so spending
   exactly the allowance every remaining week drives the cushion to zero at the
   target date. The line is a picture of the identity the app already computes. */

export function PathChart({ rows, today }: { rows: DriftRow[]; today: string }) {
  const elapsed = rows.filter((w) => w.is_elapsed);
  if (elapsed.length === 0 || rows.length < 2) {
    return (
      <p className="empty">
        The path starts once your first week closes.
      </p>
    );
  }

  const n = rows.length;
  const x = (i: number) => PAD.l + (i / (n - 1)) * PW;
  // Cushion, not drift: underspending is positive and goes up.
  const cushion = (r: DriftRow) => -num(r.cumulative_drift_minor);

  const values = elapsed.map(cushion);
  const hi = Math.max(...values, 0);
  const lo = Math.min(...values, 0);
  const span = Math.max(hi - lo, 100);
  const maxY = hi + span * 0.18;
  const minY = lo - span * 0.18;
  const y = (v: number) => PAD.t + PH - ((v - minY) / (maxY - minY)) * PH;

  const zero = y(0);
  const lastIdx = rows.findIndex((r) => r.week_start === elapsed[elapsed.length - 1].week_start);
  const nowIdx = Math.min(rows.findIndex((r) => r.week_start > today), n - 1);
  const nowX = nowIdx <= 0 ? x(lastIdx) : x(nowIdx - 1 < lastIdx ? lastIdx : nowIdx - 1);

  const pts = elapsed.map((r) => {
    const i = rows.findIndex((q) => q.week_start === r.week_start);
    return { i, cx: x(i), cy: y(cushion(r)), row: r };
  });
  const line = pts.map((p) => `${p.cx},${p.cy}`).join(" L");
  const area = `M${pts[0].cx},${zero} L${line} L${pts[pts.length - 1].cx},${zero} Z`;
  const last = pts[pts.length - 1];
  const behind = cushion(elapsed[elapsed.length - 1]) < 0;
  const extreme = behind ? Math.min(...values) : Math.max(...values);

  return (
    <div className="chartbox">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img"
           aria-label={
             `Cumulative cushion across ${n} weeks. ` +
             `Currently ${inrExact(Math.abs(cushion(elapsed[elapsed.length - 1])))} ` +
             (behind ? "behind" : "ahead") +
             " of plan, returning to zero at the target date."
           }>
        {/* Label the furthest the cushion actually reached, not the padded top
            of the axis -- a "₹2.3k" gridline on a plot that never rose above
            zero labels a value that did not happen, and at four elapsed weeks
            it collided with the zero label. */}
        {Math.abs(y(extreme) - zero) > 16 && (
          <text x={PAD.l - 6} y={y(extreme) + (extreme < 0 ? -3 : 8)}
                className="axis end">{short(extreme)}</text>
        )}
        <text x={PAD.l - 6} y={zero + 3.5} className="axis end">₹0</text>
        <line x1={PAD.l} x2={W - PAD.r} y1={zero} y2={zero} className="grid" />

        <path d={area} className={"area" + (behind ? " over" : "")} />
        <path d={`M${line}`} className={"line" + (behind ? " over" : "")} />
        <path d={`M${last.cx},${last.cy} L${x(n - 1)},${zero}`} className="proj" />
        <line x1={nowX} x2={nowX} y1={PAD.t} y2={PAD.t + PH} className="nowline" />

        {pts.map((p) => (
          <circle key={p.row.week_start} cx={p.cx} cy={p.cy}
                  r={p === last ? 3.6 : 2.6} className={"pt" + (behind ? " over" : "")} />
        ))}

        <text x={PAD.l} y={H - 8} className="axis">{dm(rows[0].week_start)}</text>
        <text x={W - PAD.r} y={H - 8} className="axis end">{dm(rows[n - 1].week_start)}</text>
      </svg>
      <div className="legend">
        <span><i className={behind ? "over" : "under"} />
          {behind ? "how far behind" : "your cushion"}</span>
        <span><i className="quiet" />
          {behind ? "how the plan claws it back" : "how the plan spends it back"}</span>
      </div>
    </div>
  );
}

/* ── week by week ───────────────────────────────────────────────────────── */

export function WeekBars({ rows }: { rows: DriftRow[] }) {
  // Default the readout to the most recent closed week, so the exact figures
  // are on screen before anything is tapped.
  const lastClosed = rows.map((r, i) => (r.is_elapsed ? i : -1)).filter((i) => i >= 0).pop();
  const [sel, setSel] = useState<number | null>(lastClosed ?? null);

  if (rows.length === 0) return <p className="empty">No weeks yet.</p>;

  const peak = Math.max(
    ...rows.map((w) => Math.max(num(w.spend_minor), num(w.prorated_baseline_minor))), 1,
  );
  // A week can net below zero once refunds exceed spending. Without a floor the
  // bar is computed with a negative height, which columnPath drops -- so the
  // week renders as empty rather than as money coming back.
  const trough = Math.min(...rows.map((w) => num(w.spend_minor)), 0);
  const step = Math.pow(10, Math.floor(Math.log10(peak / 2)));
  const maxY = Math.ceil((peak * 1.12) / step) * step;
  const minY = trough < 0 ? Math.floor((trough * 1.12) / step) * step : 0;

  const band = PW / rows.length;
  const barW = Math.min(22, band * 0.6);
  const tickHalf = Math.min(band * 0.36, barW / 2 + 4);
  const y = (v: number) => PAD.t + PH - ((v - minY) / (maxY - minY)) * PH;
  const cx = (i: number) => PAD.l + band * i + band / 2;

  const ticks = minY < 0 ? [minY, 0, maxY] : [0, maxY];
  const every = Math.ceil(rows.length / 4);
  const h = sel !== null ? rows[sel] : null;
  const zero = y(0);

  return (
    <div className="chartbox">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img"
           aria-label="Weekly discretionary spend against each week's prorated baseline">
        {ticks.map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={PAD.l - 6} y={y(t) + 3.5} className="axis end">{short(t)}</text>
          </g>
        ))}

        {rows.map((w, i) => {
          const spend = num(w.spend_minor);
          const base = num(w.prorated_baseline_minor);
          const cls = !w.is_elapsed ? "bar-live" : spend > base ? "bar-over" : "bar-under";
          const top = Math.min(zero, y(spend));
          const height = Math.abs(zero - y(spend));
          return (
            <g key={w.week_start} onPointerDown={() => setSel(sel === i ? null : i)}>
              <rect x={PAD.l + band * i} y={PAD.t} width={band} height={PH} fill="transparent" />
              {sel === i && (
                <rect x={PAD.l + band * i + 1} y={PAD.t - 4} width={band - 2} height={PH + 8}
                      rx="8" className="sel" />
              )}
              <rect x={cx(i) - barW / 2} y={PAD.t} width={barW} height={PH}
                    rx="6" className="well" />
              <path d={columnPath(cx(i) - barW / 2, top, barW, height)} className={cls} />
              {/* This week's prorated baseline. Sized off the bar, not the band --
                  with one week the band is the whole plot and a band-relative
                  tick reads as a stray rule spanning the chart. */}
              <line x1={cx(i) - tickHalf} x2={cx(i) + tickHalf}
                    y1={y(base)} y2={y(base)} className="baseline" />
              {i % every === 0 && (
                <text x={cx(i)} y={H - 8} className="axis mid">{dm(w.week_start)}</text>
              )}
            </g>
          );
        })}
      </svg>

      <div className="legend">
        <span><i className="under" />under baseline</span>
        <span><i className="over" />over</span>
        <span><i className="quiet" />this week, still running</span>
        <span><i className="dash" />baseline</span>
      </div>

      {/* The bars are an image to a screen reader, and their figures are otherwise reachable
          only by tapping one. The same numbers the readout shows, for every week at once. */}
      <ul className="sr-only">
        {rows.map((w) => {
          const delta = num(w.week_delta_minor);
          return (
            <li key={w.week_start}>
              Week of {dm(w.week_start)}: spent {inrExact(num(w.spend_minor))}, baseline{" "}
              {inrExact(num(w.prorated_baseline_minor))}
              {w.is_elapsed
                ? (delta !== 0 ? `, ${inrExact(Math.abs(delta))} ${delta > 0 ? "over" : "under"}` : "")
                : ", still running"}
            </li>
          );
        })}
      </ul>

      <div className="readout" aria-live="polite">
        {h ? (
          <>
            <strong>Week of {dm(h.week_start)}</strong>
            <span className="num">spent {inrExact(num(h.spend_minor))}</span>
            <span className="num">baseline {inrExact(num(h.prorated_baseline_minor))}</span>
            {h.is_elapsed && num(h.week_delta_minor) !== 0 && (
              <span className={"num " + (num(h.week_delta_minor) > 0 ? "up" : "ok")}>
                {inrExact(Math.abs(num(h.week_delta_minor)))}{" "}
                {num(h.week_delta_minor) > 0 ? "over" : "under"}
              </span>
            )}
            {!h.is_elapsed && <span>still running</span>}
          </>
        ) : (
          <span>Tap a week for its figures.</span>
        )}
      </div>
    </div>
  );
}

/* ── the week strip ───────────────────────────────────────────────────────
   Seven wells, one per day of the week's effective span -- not always Mon–Sun,
   because the horizon's first and last weeks are clipped and days_in_week can
   be 6. Each bar is that day's net spend; the dashed rule across it is the
   allowance that day started with.

   That rule is what makes the strip carry the whole of the old day-by-day
   chart: the allowance is recomputed each morning from what is left of the
   week divided by the days still to come, so underspending lifts the following
   days and overspending drops them, and the movement is visible across seven
   dashes without a second axis.                                              */

export type DayPoint = {
  date: string;      // yyyy-mm-dd, IST
  spend: number;     // paise, net of qualifying refunds
  allowance: number; // paise available that morning
  isToday: boolean;
  isPast: boolean;
};

export function WeekStrip({ points }: { points: DayPoint[] }) {
  const [sel, setSel] = useState<string | null>(null);
  const scale = Math.max(
    ...points.map((p) => Math.max(p.spend, p.isPast ? p.allowance : 0)), 1,
  );
  const h = points.find((p) => p.date === sel) ?? null;

  return (
    <>
      <div className="weekstrip" role="group" aria-label="Spend by day this week">
        {points.map((p) => {
          const over = p.isPast && p.spend > p.allowance;
          const barPct = Math.max(0, Math.min(100, (p.spend / scale) * 100));
          // Capped just short of the top: the marker is a zero-height element
          // carrying a border, so at exactly 100% it lands on the well's edge
          // and the overflow clip eats it -- which happened on the one day that
          // sets the scale, i.e. usually today.
          const markPct = Math.max(0, Math.min(97, (p.allowance / scale) * 100));
          return (
            <button type="button" key={p.date}
                    className={"wday" + (p.isToday ? " now" : "") + (sel === p.date ? " sel" : "")}
                    aria-pressed={sel === p.date}
                    aria-current={p.isToday ? "date" : undefined}
                    aria-label={`${weekday(p.date)} ${dm(p.date)}`}
                    onClick={() => setSel(sel === p.date ? null : p.date)}>
              <span className="wwell">
                {p.isPast && p.allowance > 0 &&
                  <i className="wmark" style={{ bottom: markPct + "%" }} />}
                {p.spend > 0 &&
                  <i className={"wbar" + (over ? " over" : "")} style={{ height: barPct + "%" }} />}
              </span>
              <span className="wlabel">{weekday(p.date).slice(0, 1)}</span>
            </button>
          );
        })}
      </div>
      <div className="readout" aria-live="polite">
        {h ? (
          <>
            <strong>{weekday(h.date)} {dm(h.date)}</strong>
            {h.isPast ? (
              <>
                <span className="num">spent {inrExact(h.spend)}</span>
                <span className="num">started with {inrExact(h.allowance)}</span>
              </>
            ) : (
              <span>still to come</span>
            )}
          </>
        ) : (
          <span>Bars are spend · dashes are each day&apos;s budget</span>
        )}
      </div>
    </>
  );
}

/* ── pace ─────────────────────────────────────────────────────────────────
   Two bars rather than two tiles. The comparison IS the information, and a
   tile row makes the reader do the subtraction. */

export function PaceBars({ actual, baseline }: { actual: number; baseline: number }) {
  const scale = Math.max(actual, baseline, 1);
  return (
    <div>
      <div className="trackrow">
        <p className="lab"><span>You</span><span className="num">{inrExact(actual)}</span></p>
        <div className="bar">
          <i className={actual > baseline ? "over" : ""}
             style={{ width: (actual / scale) * 100 + "%" }} />
        </div>
      </div>
      <div className="trackrow">
        <p className="lab"><span>Baseline</span><span className="num">{inrExact(baseline)}</span></p>
        <div className="bar"><i className="quiet" style={{ width: (baseline / scale) * 100 + "%" }} /></div>
      </div>
    </div>
  );
}
