import type { ReactNode } from "react";
import { inrExact } from "./money";
import { sharePercents } from "./totals";

/* ── icons ────────────────────────────────────────────────────────────────
   Drawn on a 24px grid at 1.7 stroke. An initial letter is a placeholder, not
   an icon -- "T" for Travel carries no meaning, and Travel/Rent and
   Food/Groceries collide on first letters anyway. Unknown categories fall back
   to a tag rather than inventing a glyph.                                   */

const GLYPHS: Record<string, JSX.Element> = {
  Food: <><path d="M4 12h16a8 8 0 0 1-16 0z" /><path d="M9 5.5v2M12 4.5v3M15 5.5v2" /></>,
  Dinner: <><path d="M4 12h16a8 8 0 0 1-16 0z" /><path d="M9 5.5v2M12 4.5v3M15 5.5v2" /></>,
  Travel: <><path d="M21 3.5 3 11l7 2.8L12.8 21z" /><path d="M21 3.5 10 14" /></>,
  Commute: <><rect x="4.5" y="5" width="15" height="10.5" rx="2.5" /><path d="M4.5 11.5h15M8 19v-2.5M16 19v-2.5" /></>,
  Groceries: <><path d="M4 9h16l-1.6 10.5H5.6z" /><path d="M8.6 9 10.8 4M15.4 9 13.2 4" /></>,
  Shopping: <><path d="M5 8h14l-1.1 12H6.1z" /><path d="M9 8V6.2a3 3 0 0 1 6 0V8" /></>,
  Health: <path d="M12 20s-7-4.4-7-9a3.9 3.9 0 0 1 7-2.4A3.9 3.9 0 0 1 19 11c0 4.6-7 9-7 9z" />,
  Misc: <><circle cx="6.2" cy="12" r="1.3" className="fill" /><circle cx="12" cy="12" r="1.3" className="fill" /><circle cx="17.8" cy="12" r="1.3" className="fill" /></>,
  Rent: <><path d="M4 11l8-6 8 6v9H4z" /><path d="M10 20v-5.5h4V20" /></>,
  Rentals: <><path d="M4 8l8-4 8 4v8l-8 4-8-4z" /><path d="M4 8l8 4 8-4M12 12v8" /></>,
  Subscriptions: <><path d="M4.5 9.5h12l-3.2-3.2M19.5 14.5h-12l3.2 3.2" /></>,
  Stipend: <><path d="M12 4.5v11M8 12l4 3.5 4-3.5" /><path d="M4.5 19.5h15" /></>,
};

export function CategoryIcon({ name }: { name: string }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {GLYPHS[name] ?? <><path d="M4 4h8l8 8-8 8-8-8z" /><circle cx="8.5" cy="8.5" r="1.2" className="fill" /></>}
    </svg>
  );
}

const HUES: Record<string, string> = {
  Food: "--c-food",
  Groceries: "--c-groceries",
  Commute: "--c-commute",
  Travel: "--c-travel",
  Shopping: "--c-shopping",
  Health: "--c-health",
  Misc: "--c-misc",
};

// Colour is decided by the LINK COLUMNS, not by the category [invariant 2].
// `Travel` holds both the committed flight and a discretionary weekend trip;
// only the second one gets a hue. Committed spend is neutral wherever it
// appears, because it never touches the weekly allowance [invariant 4] -- so
// "which of these is mine to move" is answerable without reading a label.
export function catColor(name: string | null, discretionary = true): string {
  if (!discretionary) return "var(--c-fixed)";
  return `var(${HUES[name ?? ""] ?? "--c-misc"})`;
}

export function Glyph({ name, discretionary = true, large = false }: {
  name: string | null; discretionary?: boolean; large?: boolean;
}) {
  return (
    <span className={"glyph" + (large ? " lg" : "")}
          style={{ color: catColor(name, discretionary) }}>
      <CategoryIcon name={name ?? ""} />
    </span>
  );
}

// The ledger folded into Insights a second time [21 Sep 2026], and this time it
// stays: the two screens were the same errand (the ledger is evidence for the
// summaries above it) and having them a tab apart cost a whole tab for a list
// that reads fine under a SectionHead. Two tabs now: the Health tab came out on
// 7 Oct 2026 because it was not being used.
export type TabId = "today" | "insights";

export function TabIcon({ id }: { id: TabId }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {id === "today" && <g><circle cx="12" cy="12" r="8.5" /><path d="M12 7.5V12l3 2" /></g>}
      {id === "insights" && <g><path d="M4 16.5 9 11l3.5 3L20 6.5" /><path d="M4 20h16" /></g>}
    </svg>
  );
}

/* One row of a list you can open: a name, a line of detail under it, a figure on
   the right, and a chevron.
   ──────────────────────────────────────────────────────────────────────────
   Commitments and Income both shipped this as a .prow carrying an inline chip, and
   both scrolled sideways inside the sheet. A flex item will not shrink below its own
   content unless it is told it may, so a long chip -- "Monthly · next 20 Oct · ends
   20 Dec" -- pushed the amount past the right edge and the sheet grew a horizontal
   axis it should never have. `min-width: 0` on the growing half is the fix, and the
   detail moves to its own line where it has room to wrap.

   One component rather than the same markup four times, for the reason that keeps
   coming up here: four copies is four chances to fix three of them. */
export function ListRow({ name, meta, value, open, onClick }: {
  name: string;
  meta?: string;
  value?: string;
  open?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className="prow listrow" aria-expanded={open} onClick={onClick}>
      <span className="pmain">
        <span className="pname">{name}</span>
        {meta && <span className="pmeta">{meta}</span>}
      </span>
      <span className="trail">
        {value && <span className="v num">{value}</span>}
        <span className="go"><Icon name="right" /></span>
      </span>
    </button>
  );
}

export function Icon({ name }: { name: "search" | "close" | "down" | "right" | "plus" }) {
  return (
    <svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">
      {name === "search" && <g><circle cx="11" cy="11" r="6.5" /><path d="m16 16 4 4" /></g>}
      {name === "close" && <path d="M6 6l12 12M18 6L6 18" />}
      {name === "down" && <path d="m7 10 5 5 5-5" />}
      {name === "right" && <path d="m9.5 6 6 6-6 6" />}
      {name === "plus" && <path d="M12 5v14M5 12h14" />}
    </svg>
  );
}

/* ── layout primitives ──────────────────────────────────────────────────── */

export function SectionHead({ title, aside, onAside }: {
  title: string; aside?: string; onAside?: () => void;
}) {
  return (
    <div className="sechead">
      <h2>{title}</h2>
      {aside && (onAside
        ? <button type="button" className="aside" onClick={onAside}>{aside}</button>
        : <span className="aside">{aside}</span>)}
    </div>
  );
}

export function Card({ children, flush = false, className }: {
  children: ReactNode; flush?: boolean; className?: string;
}) {
  return (
    <section className={"card" + (flush ? " flush" : "") + (className ? " " + className : "")}>
      {children}
    </section>
  );
}

export function Bar({ pct, tone = "accent" }: {
  pct: number; tone?: "accent" | "over" | "quiet";
}) {
  const w = Math.max(0, Math.min(100, pct));
  return (
    <div className="bar">
      <i className={tone === "accent" ? "" : tone} style={{ width: w + "%" }} />
    </div>
  );
}

/* Part-to-whole as one object. Segments are proportional, but identity never
   rests on colour: every segment is named and figured in the rows underneath. */
export function Spectrum({ parts, tall = false }: {
  parts: { key: string; minor: number; color: string }[]; tall?: boolean;
}) {
  const shown = parts.filter((p) => p.minor > 0);
  return (
    <div className={"spectrum" + (tall ? " tall" : "")}>
      {shown.map((p) => (
        <i key={p.key} style={{ flexGrow: p.minor, background: p.color }} />
      ))}
    </div>
  );
}

export type CatRow = {
  key: string;
  name: string;
  color: string;
  minor: number;
  meta?: string;
  pct?: number;
  trend?: { text: string; tone: "up" | "ok" };
};

export function CategoryRows({ rows, onPick }: {
  rows: CatRow[]; onPick?: (key: string) => void;
}) {
  return (
    <ul className="catlist">
      {rows.map((r) => (
        <li key={r.key}>
          <button type="button" className="catrow"
                  onClick={onPick ? () => onPick(r.key) : undefined}
                  disabled={!onPick}>
            <span className="cdot" style={{ background: r.color }} />
            <span>
              <span className="cname">{r.name}</span>
              {r.meta && <span className="cmeta">{r.meta}</span>}
            </span>
            {r.trend
              ? <span className={"cval num " + r.trend.tone}>{r.trend.text}</span>
              : (
                <span className="cval num">
                  {inrExact(r.minor)}
                  {r.pct !== undefined && <small>{r.pct}%</small>}
                </span>
              )}
          </button>
        </li>
      ))}
    </ul>
  );
}

// Re-exported so callers building a Spectrum and its key from the same figures
// get percentages that sum to exactly 100 rather than to 99 or 101.
export { sharePercents };

/* UNUSED, deliberately kept. This rendered the landing build-up, which came off
   both screens in f109aaf because the surplus it totalled is money already owed
   to bills falling days after the goal date. Left here for a future goal screen
   that has an honest figure to build up. Do not wire it back into Plan or Today.

   A signed build-up ending in its own total: what you hold, plus what is still
   coming, minus what is still going out. Rows rather than a chart because the
   point is the arithmetic -- every line is an addend the reader can check
   against the line below.
   Only the total carries weight. Painting "committed to post" red would read
   as an alarm, and it is not one: that money was always going to leave, and
   was subtracted before the baseline was set. The outflows are signed. */
export function Ledger({ rows, total }: {
  rows: { label: string; note?: string; minor: number; signed?: boolean }[];
  total: { label: string; minor: number };
}) {
  return (
    <>
      {rows.map((r) => (
        <div className="lrow" key={r.label}>
          <span className="k">
            {r.label}
            {r.note && <em className="chip">{r.note}</em>}
          </span>
          <span className="v num">
            {r.signed && (r.minor < 0 ? "−" : "+")}
            {inrExact(r.signed ? Math.abs(r.minor) : r.minor)}
          </span>
        </div>
      ))}
      <div className="lrow total">
        <span className="k">{total.label}</span>
        <span className="v num">{inrExact(total.minor)}</span>
      </div>
    </>
  );
}

/* What a form will change, and what it will leave alone.
   ──────────────────────────────────────────────────────────────────────────
   Three figures, always the same three and always in the same order, so the
   answer to "what does this touch" is read rather than parsed. It replaced a
   sentence per option, and the sentences had drifted: each named the two
   figures its own case made interesting and stayed quiet about the third, so
   the one that never moves -- the allowance, on every settlement -- was the
   one least often said out loud.

   "No change" is written, not omitted. A missing row reads as an oversight;
   the whole point here is that not moving is a fact about the row. */
export type Effect = { k: string; v: string };

export function Effects({ rows }: { rows: Effect[] }) {
  return (
    <div className="effects">
      {rows.map((r) => (
        <div className="erow" key={r.k}>
          <span className="k">{r.k}</span>
          <span className={"v" + (r.v === "No change" ? " nil" : "")}>{r.v}</span>
        </div>
      ))}
    </div>
  );
}

export function Skeleton({ h, w, mt }: { h: number; w?: string; mt?: number }) {
  return <div className="sk" style={{ height: h, width: w ?? "100%", marginTop: mt ?? 0 }} />;
}
