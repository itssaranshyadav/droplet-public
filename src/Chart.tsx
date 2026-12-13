import { useState } from "react";
import { num, inrExact, dm, weekday } from "./money";
import type { SpendWeek } from "./api";

/* Charts.
   ──────────────────────────────────────────────────────────────────────────
   Every one of these is tap-to-select, not hover: on the iPhone this app is built for
   a hover layer does not exist. Selection persists until you tap the same band again,
   and the readout sits below the plot at a fixed minimum height, so selecting does not
   reflow the page.

   None of the plot geometry is a data source: the charts are role="img" with a
   summary label, and every figure they show is also reachable as text.

   The goal's path chart went with the goal [0043]. There is no target for a line to
   run toward any more.                                                        */

// Axis ticks only. Rounds to something readable; the exact value lives in the
// readout. The sign is part of the label, so an axis that crosses zero reads as one.
function short(minor: number): string {
  const sign = minor < 0 ? "−" : "";
  const r = Math.abs(minor) / 100;
  if (r >= 1000) {
    const k = (r / 1000).toFixed(r >= 10000 ? 0 : 1).replace(/\.0$/, "");
    return sign + "₹" + k + "k";
  }
  return sign + "₹" + Math.round(r);
}

// Rounded at both ends, because each bar grows inside a rounded well.
function columnPath(x: number, y: number, w: number, h: number, r = 6): string {
  const rr = Math.min(r, w / 2, h / 2);
  if (h <= 0.5) return "";
  return `M${x} ${y + rr} Q${x} ${y} ${x + rr} ${y} L${x + w - rr} ${y} Q${x + w} ${y} ${x + w} ${y + rr} L${x + w} ${y + h - rr} Q${x + w} ${y + h} ${x + w - rr} ${y + h} L${x + rr} ${y + h} Q${x} ${y + h} ${x} ${y + h - rr} Z`;
}

const W = 340, H = 150;
const PAD = { l: 36, r: 8, t: 14, b: 26 };
const PW = W - PAD.l - PAD.r;
const PH = H - PAD.t - PAD.b;

/* ── week by week ─────────────────────────────────────────────────────────
   v_spend_week, one bar per week since the usual week started counting [0043], with
   one dashed line across all of them at the usual week as it stands now. A week above
   the line spent more than you now usually do; nothing about that is a verdict, so the
   bars are not red for it -- red is money leaving [rule 3]. The week still running is
   sky blue, because it is not finished and should not be read as one that was.

   Only the most recent 17 weeks are drawn: past that a band is narrower than a thumb
   and the oldest weeks barely count toward the usual figure anyway (0.7^16 ≈ 0.3%). */

const SHOWN = 17;

export function WeekBars({ weeks, usual }: { weeks: SpendWeek[]; usual: number }) {
  const rows = weeks.slice(-SHOWN);
  // Default the readout to the most recent complete week, so exact figures are on
  // screen before anything is tapped.
  const lastDone = rows.map((r, i) => (r.is_complete ? i : -1)).filter((i) => i >= 0).pop();
  const [sel, setSel] = useState<number | null>(lastDone ?? null);

  if (rows.length === 0) return <p className="foot">No weeks yet.</p>;

  const peak = Math.max(...rows.map((w) => num(w.spend_minor)), usual, 1);
  // A week can net below zero once refunds exceed spending; without a floor the bar
  // would be drawn with a negative height and vanish.
  const trough = Math.min(...rows.map((w) => num(w.spend_minor)), 0);
  const step = Math.pow(10, Math.floor(Math.log10(peak / 2)));
  const maxY = Math.ceil((peak * 1.12) / step) * step;
  const minY = trough < 0 ? Math.floor((trough * 1.12) / step) * step : 0;

  const band = PW / rows.length;
  const barW = Math.min(24, band * 0.62);
  const y = (v: number) => PAD.t + PH - ((v - minY) / (maxY - minY)) * PH;
  const cx = (i: number) => PAD.l + band * i + band / 2;
  const zero = y(0);
  const every = Math.ceil(rows.length / 4);
  const h = sel !== null ? rows[sel] : null;

  return (
    <div className="chartbox">
      <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img"
           aria-label={`Spending in each of the last ${rows.length} weeks, against a usual week of ${inrExact(usual)}`}>
        {(minY < 0 ? [minY, 0, maxY] : [0, maxY]).map((t) => (
          <g key={t}>
            <line x1={PAD.l} x2={W - PAD.r} y1={y(t)} y2={y(t)} className="grid" />
            <text x={PAD.l - 6} y={y(t) + 3.5} className="axis end">{short(t)}</text>
          </g>
        ))}

        {rows.map((w, i) => {
          const spend = num(w.spend_minor);
          const top = Math.min(zero, y(spend));
          const height = Math.abs(zero - y(spend));
          return (
            <g key={w.week_start} onPointerDown={() => setSel(sel === i ? null : i)}>
              <rect x={PAD.l + band * i} y={PAD.t} width={band} height={PH} fill="transparent" />
              {sel === i && (
                <rect x={PAD.l + band * i + 1} y={PAD.t - 4} width={band - 2} height={PH + 8}
                      rx="8" className="sel" />
              )}
              <rect x={cx(i) - barW / 2} y={PAD.t} width={barW} height={PH} rx="6" className="well" />
              <path d={columnPath(cx(i) - barW / 2, top, barW, height)}
                    className={w.is_complete ? "bar-done" : "bar-live"} />
              {i % every === 0 && (
                <text x={cx(i)} y={H - 8} className="axis mid">{dm(w.week_start)}</text>
              )}
            </g>
          );
        })}

        {usual > 0 && (
          <line x1={PAD.l} x2={W - PAD.r} y1={y(usual)} y2={y(usual)} className="usual" />
        )}
      </svg>

      <div className="legend">
        <span><i className="done" />a week</span>
        <span><i className="live" />this week, still running</span>
        {usual > 0 && <span><i className="dash" />your usual week</span>}
      </div>

      {/* The bars are an image to a screen reader; the same figures, every week at once. */}
      <ul className="sr-only">
        {rows.map((w) => (
          <li key={w.week_start}>
            Week of {dm(w.week_start)}: spent {inrExact(num(w.spend_minor))}
            {w.is_complete ? "" : ", still running"}
          </li>
        ))}
      </ul>

      <div className="readout" aria-live="polite">
        {h ? (
          <>
            <strong>Week of {dm(h.week_start)}</strong>
            <span className="num">spent {inrExact(num(h.spend_minor))}</span>
            {usual > 0 && h.is_complete && num(h.spend_minor) !== usual && (
              <span className="num">
                {inrExact(Math.abs(num(h.spend_minor) - usual))}{" "}
                {num(h.spend_minor) > usual ? "above" : "below"} your usual week
              </span>
            )}
            {!h.is_complete && <span>still running</span>}
          </>
        ) : (
          <span>Tap a week for its figures.</span>
        )}
      </div>
    </div>
  );
}

/* ── the week strip ───────────────────────────────────────────────────────
   Seven day buttons, Monday to Sunday. Each bar is that day's net spend; each
   dashed rule is that day's limit -- what was left of the usual week that morning,
   shared over the days still to come [8 Nov 2026]. A bar past its own line is red:
   money leaving faster than the week allows. Tapping a day says spent of limit.

   Days are buttons [rule 1]: at 390px each is 47px wide, over the 44px floor.  */

export type DayPoint = {
  date: string;      // yyyy-mm-dd, IST
  spend: number;     // paise, net of qualifying refunds
  limit: number;     // paise: the usual week's remainder that morning / days to go
  isToday: boolean;
  isPast: boolean;
};

export function WeekStrip({ points }: { points: DayPoint[] }) {
  const [sel, setSel] = useState<string | null>(null);
  const scale = Math.max(...points.map((p) => Math.max(p.spend, p.limit)), 1) * 1.15;
  const h = points.find((p) => p.date === sel) ?? null;

  return (
    <>
      <div className="weekstrip" role="group" aria-label="Spend by day this week">
        {points.map((p) => {
          const barPct = Math.max(0, Math.min(100, (p.spend / scale) * 100));
          const limitPct = Math.min(97, (p.limit / scale) * 100);
          const over = p.spend > 0 && p.spend > p.limit;
          return (
            <button type="button" key={p.date}
                    className={"wday" + (p.isToday ? " now" : "") + (p.isPast ? " past" : "")
                      + (over ? " over" : "") + (sel === p.date ? " sel" : "")}
                    aria-pressed={sel === p.date}
                    aria-current={p.isToday ? "date" : undefined}
                    aria-label={`${weekday(p.date)} ${dm(p.date)}${over ? ", over its limit" : ""}`}
                    onClick={() => setSel(sel === p.date ? null : p.date)}>
              <span className="wwell">
                {p.spend > 0 && <i className="wbar" style={{ height: barPct + "%" }} />}
                <i className="wpace" style={{ bottom: limitPct + "%" }} />
              </span>
              <span className="wlabel">{weekday(p.date).slice(0, 1)}</span>
            </button>
          );
        })}
      </div>
      <div className="readout" aria-live="polite">
        {h && (
          <>
            <strong>{weekday(h.date)} {dm(h.date)}</strong>
            <span className="num">
              {h.isPast ? `${inrExact(h.spend)} of ${inrExact(h.limit)}` : `limit ${inrExact(h.limit)}`}
            </span>
          </>
        )}
      </div>
    </>
  );
}
