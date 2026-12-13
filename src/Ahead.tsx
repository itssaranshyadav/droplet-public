import { useEffect, useState } from "react";
import { dm, dmy, inr, inrExact, istDate, num } from "./money";
import type { Forecast, PathPoint } from "./api";
import { Card, Icon, SectionHead } from "./Bits";

/* What will I have on…
   ──────────────────────────────────────────────────────────────────────────
   A card on Insights, not a sheet [8 Nov 2026], by request, with the path to the
   date drawn as a line: the bank today, falling a usual day at a time, stepping down on
   each bill and up on each payment in. Every point is balance_on's own answer
   (balance_path, 0044), so the line, the figure and the four lines under it agree.

   It opens on 20 December with the figure already showing [15 Nov 2026], by
   request -- the one exception to invariant 9, made for this card only. The figure
   and net worth always show; tapping the block opens and closes the graph and the
   breakdown under it [16 Nov 2026, "keep the number there and open the graph when I
   click on it"]. Fetched when the card mounts and again when the date changes.

   Tapping Bills opens Commitments, the list those bills come from [15 Nov 2026].

   Net worth on the date sits under the answer [16 Nov 2026], by request: the
   projected bank balance plus everything else net worth holds now (Savings, Splitwise), i.e.
   projected + (net worth now − bank now). Nothing schedules a move in Savings or
   Splitwise, so both are carried at today's figure. The big figure stays the bank alone:
   Splitwise money is not in the bank until someone settles.

   Opening and closing is one height transition (.aheadmore, grid rows 0fr to 1fr),
   so the controls below slide rather than jump. The details stay mounted until the
   close has finished, then leave the page: hidden is still absent.             */

export type AheadData = { row: Forecast | null; path: PathPoint[] };

/* 20 December, the date asked for: this year's, or next year's once it has passed. */
export function defaultAheadDate(today: string): string {
  const y = Number(today.slice(0, 4));
  const d = `${y}-12-20`;
  return d >= today ? d : `${y + 1}-12-20`;
}

export default function Ahead({ load, onBills, netWorthNow }: {
  load: (onDate: string) => Promise<AheadData>;
  onBills: () => void;
  // v_net_worth's figure now; null when it could not be read.
  netWorthNow: number | null;
}) {
  const today = istDate(new Date().toISOString());
  const [when, setWhen] = useState(defaultAheadDate(today));
  // The details (graph and breakdown) open on a tap; the figures never hide.
  const [shown, setShown] = useState(false);
  const [got, setGot] = useState<AheadData | null>(null);
  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  // Mounted details: true from the moment they open until the close has finished.
  const [drawn, setDrawn] = useState(false);

  // Fetch ahead of the tap. The last answer stays up while a new date loads, so
  // changing the date never collapses the card.
  useEffect(() => {
    if (!when) return;
    let live = true;
    setBusy(true);
    setErr(null);
    load(when)
      .then((d) => { if (live) { setGot(d); setBusy(false); } })
      .catch((e) => { if (live) { setErr(e instanceof Error ? e.message : String(e)); setBusy(false); } });
    return () => { live = false; };
  }, [when, load]);

  const row = got?.row ?? null;
  const open = shown && row !== null && got !== null;
  const ready = row !== null;
  useEffect(() => { if (open) setDrawn(true); }, [open]);

  return (
    <>
      <SectionHead title="What will I have on…" />
      <Card className="ahead">
        <label className="label" htmlFor="ah-when" style={{ marginTop: 0 }}>Date</label>
        <input id="ah-when" className="input" type="date" value={when} min={today}
               onChange={(e) => setWhen((e.target as HTMLInputElement).value)} />

        <button type="button" className={"blk press f-blue answer reveal" + (ready && busy ? " stale" : "")}
                aria-expanded={open} onClick={() => setShown(!shown)}>
          <span className="ak">In the bank on {dmy(when)}</span>
          {ready && row
            ? <span className="av num">{inrExact(num(row.projected_minor))}</span>
            : <span className="av num" aria-hidden="true">₹ ••,•••</span>}
          <span className="am">
            {ready && row
              ? (row.days_ahead > 0 ? `${row.days_ahead} days from now` : "Today")
              : err ? "Could not work it out" : "Working it out…"}
            {ready && <span className={"aheadchev" + (open ? " up" : "")}><Icon name="down" /></span>}
          </span>
        </button>

        {err && <p className="foot err" role="status">{err}</p>}

        {ready && row && netWorthNow !== null && (
          <div className="panel aheadnw">
            <div className="row"><span className="rmain">
                <span className="k">Net worth on {dm(when)}</span>
                <span className="meta">With Savings and Splitwise as they are now</span>
              </span>
              <span className="v num">
                {inrExact(num(row.projected_minor) + netWorthNow - num(row.bank_now_minor))}
              </span></div>
          </div>
        )}

        <div className={"aheadmore" + (open ? " open" : "")}
             onTransitionEnd={(e) => {
               // Opacity runs exactly as long as the height, and every engine animates it.
               if (e.target === e.currentTarget && e.propertyName === "opacity" && !open) setDrawn(false);
             }}>
          <div className="aheadinner">
            {drawn && got && row && (
              <>
                {got.path.length > 1 && <PathChart path={got.path} />}
                <div className="panel" style={{ marginTop: 16 }}>
                  <div className="row"><span className="rmain"><span className="k">In the bank now</span></span>
                    <span className="v num">{inrExact(num(row.bank_now_minor))}</span></div>
                  <div className="row"><span className="rmain">
                      <span className="k">Spending</span>
                      <span className="meta">{inrExact(num(row.avg_daily_minor))} a day</span>
                    </span>
                    <span className="v num out">−{inrExact(num(row.discretionary_minor))}</span></div>
                  <button type="button" className="row rowlink" onClick={onBills}>
                    <span className="rmain">
                      <span className="k">Bills</span>
                      <span className="meta">{row.committed_count} due</span>
                    </span>
                    <span className="v num out">−{inrExact(num(row.committed_minor))}</span>
                    <span className="go" aria-hidden="true"><Icon name="right" /></span>
                  </button>
                  <div className="row"><span className="rmain">
                      <span className="k">Coming in</span>
                      <span className="meta">{row.income_count} due</span>
                    </span>
                    <span className="v num in">+{inrExact(num(row.income_minor))}</span></div>
                </div>
              </>
            )}
          </div>
        </div>
      </Card>
    </>
  );
}

/* The line from today to the date. Tap anywhere on it for that day's figure
   [rule 1: tap, never hover]; the lowest point is marked on the line and named in
   text, because the low before the stipend is usually the thing being asked about.

   Read without tapping [8 Nov 2026, "I can't see what this graph is trying to
   say"]: amounts up the side on a round-number grid, a tick under every day (every
   Monday past six weeks), and the date under each Monday (each 1st past six weeks),
   so the distance between two points reads as days. */
function PathChart({ path }: { path: PathPoint[] }) {
  const [sel, setSel] = useState<number | null>(null);
  const W = 320, H = 180, PL = 44, PR = 8, PT = 14, PB = 30;
  const vals = path.map((p) => num(p.projected_minor));
  const n = path.length;
  const ticks = niceTicks(Math.min(...vals, 0), Math.max(...vals, 0));
  const x = (i: number) => PL + (i / (n - 1)) * (W - PL - PR);
  const yIn = (t: number[]) => (v: number) =>
    PT + ((t[t.length - 1] - v) / (t[t.length - 1] - t[0] || 1)) * (H - PT - PB);
  // The lowest point is labelled under its dot, so it needs a little floor beneath it.
  if (yIn(ticks)(Math.min(...vals)) > H - PB - 18) ticks.unshift(ticks[0] - (ticks[1] - ticks[0]));
  const lo = ticks[0];
  const y = yIn(ticks);
  const base = H - PB;
  const line = vals.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const floor = y(Math.max(lo, 0));
  const area = `${line}L${x(n - 1).toFixed(1)},${floor.toFixed(1)}L${x(0)},${floor.toFixed(1)}Z`;
  const low = vals.indexOf(Math.min(...vals));
  const pick = sel;

  // Days: a tick for each, a label on Mondays. Past six weeks, Mondays and the 1st.
  const long = n > 43;
  const dayTicks: number[] = [], dayLabels: number[] = [];
  path.forEach((p, i) => {
    const d = new Date(p.on_date + "T00:00:00Z");
    const monday = d.getUTCDay() === 1, first = d.getUTCDate() === 1;
    if (!long || monday) dayTicks.push(i);
    if (long ? first : monday) dayLabels.push(i);
  });
  // The first day is always named; a Monday too close to it gives way.
  const labels = [0, ...dayLabels.filter((i) => x(i) - x(0) > 34)];
  // And the last day, unless a label already sits near it.
  if (x(n - 1) - x(labels[labels.length - 1]) > 40) labels.push(n - 1);

  const choose = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const f = (e.clientX - r.left) / r.width;
    const i = Math.round(((f * W - PL) / (W - PL - PR)) * (n - 1));
    setSel(Math.max(0, Math.min(n - 1, i)));
  };

  // The low's own label sits under its dot: nothing on the line is lower.
  const lowY = y(vals[low]);
  const lowLabelY = lowY + 17;
  const lowAnchor = x(low) > W - 60 ? "end" : x(low) < PL + 30 ? "start" : "middle";

  return (
    <div className="pathchart">
      <svg viewBox={`0 0 ${W} ${H}`} role="img" onPointerUp={choose}
           aria-label={`Bank balance from ${inr(vals[0])} today to ${inr(vals[n - 1])} on `
             + `${dm(path[n - 1].on_date)}, lowest ${inr(vals[low])} on ${dm(path[low].on_date)}`}>
        {ticks.map((t) => (
          <g key={t}>
            <line className={t === 0 && lo < 0 ? "zero" : "pgrid"} x1={PL} x2={W - PR} y1={y(t)} y2={y(t)} />
            <text className="plab" x={PL - 6} y={y(t) + 4} textAnchor="end">{short(t)}</text>
          </g>
        ))}
        <path className="parea" d={area} />
        <path className="pline" d={line} />
        <line className="paxis" x1={PL} x2={W - PR} y1={base} y2={base} />
        {dayTicks.map((i) => (
          <line key={i} className="ptick" x1={x(i)} x2={x(i)} y1={base}
                y2={base + (labels.includes(i) ? 6 : 3)} />
        ))}
        {labels.map((i) => (
          <text key={i} className="plab" x={x(i)} y={H - 8}
                textAnchor={i === 0 ? "start" : x(i) > W - PR - 20 ? "end" : "middle"}>
            {dm(path[i].on_date)}
          </text>
        ))}
        <circle className="plow" cx={x(low)} cy={lowY} r={4} />
        {pick === null && (
          <text className="plab strong" x={x(low)} y={lowLabelY} textAnchor={lowAnchor}>
            {inr(vals[low])}
          </text>
        )}
        {pick !== null && (
          <>
            <line className="pcursor" x1={x(pick)} x2={x(pick)} y1={PT} y2={base} />
            <circle className="pdot" cx={x(pick)} cy={y(vals[pick])} r={5} />
          </>
        )}
      </svg>
      <p className="readout" aria-live="polite">
        {pick !== null
          ? <><strong>{dm(path[pick].on_date)}</strong> <span className="num">{inrExact(vals[pick])}</span></>
          : <><span>Lowest</span> <strong className="num">{inrExact(vals[low])}</strong>
              <span>on {dm(path[low].on_date)}</span></>}
      </p>
    </div>
  );
}

/* Three to five round amounts spanning lo..hi, in paise: steps of 1, 2, 2.5 or 5
   times a power of ten rupees. */
function niceTicks(lo: number, hi: number): number[] {
  const range = Math.max(hi - lo, 100000);
  const raw = range / 4;
  const pow = Math.pow(10, Math.floor(Math.log10(raw)));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * pow).find((s) => range / s <= 4) ?? 10 * pow;
  const out: number[] = [];
  for (let t = Math.floor(lo / step) * step; t <= Math.ceil(hi / step) * step + 1; t += step) out.push(t);
  return out;
}

/* ₹20k, ₹1.5L: the side labels have to fit in forty-odd units. */
function short(minor: number): string {
  const r = minor / 100, a = Math.abs(r), sign = r < 0 ? "−" : "";
  const trim = (v: number) => (Math.round(v * 10) / 10).toString();
  if (a >= 100000) return `${sign}₹${trim(a / 100000)}L`;
  if (a >= 1000) return `${sign}₹${trim(a / 1000)}k`;
  return `${sign}₹${Math.round(a)}`;
}
