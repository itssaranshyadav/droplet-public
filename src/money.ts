// Money is bigint paise everywhere. PostgREST serialises bigint inconsistently --
// sometimes a JSON number, sometimes a string -- so every read is coerced once, here.
export function num(v: number | string | null | undefined): number {
  if (v === null || v === undefined) return 0;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : 0;
}

const whole = new Intl.NumberFormat("en-IN", { maximumFractionDigits: 0 });
const exact = new Intl.NumberFormat("en-IN", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

// Paise -> rupees, Indian digit grouping (1,50,000 not 150,000). Rounded only at the
// point of display; the stored value stays integral paise.
export function inr(minor: number): string {
  // Round the magnitude first, then sign it: Math.round(-0.4) is -0, which printed "-₹0",
  // and Math.round(-2.5) is -2 where +2.5 is 3. Half away from zero both ways.
  const rupees = Math.round(Math.abs(minor) / 100);
  return (minor < 0 && rupees > 0 ? "-" : "") + "₹" + whole.format(rupees);
}

// Same, keeping paise. For lists, where 447.90 and 448 are different claims.
export function inrExact(minor: number): string {
  return (minor < 0 ? "-" : "") + "₹" + exact.format(Math.abs(minor) / 100);
}

const DAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun",
             "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

// Dates arrive already bucketed by the SQL's IST boundary. These format the plain
// yyyy-mm-dd strings without constructing a local Date, which would re-apply the
// browser's timezone and undo that.
export function dmy(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return `${d} ${MON[m - 1]} ${y}`;
}

export function dm(iso: string): string {
  const [, m, d] = iso.slice(0, 10).split("-").map(Number);
  return `${d} ${MON[m - 1]}`;
}

export function weekday(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return DAY[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}


export function monthName(iso: string): string {
  const [, m] = iso.slice(0, 10).split("-").map(Number);
  return MONTH_FULL[m - 1];
}

const MONTH_FULL = ["January", "February", "March", "April", "May", "June", "July",
                    "August", "September", "October", "November", "December"];

// Plain yyyy-mm-dd arithmetic through Date.UTC, so the browser's timezone cannot
// shift a boundary the SQL already decided in IST. Was duplicated in two tabs.
export function addDays(iso: string, n: number): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d) + n * 86_400_000).toISOString().slice(0, 10);
}

// Whole paise from what was typed, with no float multiplication in the way (4.85 * 100
// is 484.99999999999994 before anything rounds it) [invariant 1]. Digits with at most
// two decimals, else null. For arithmetic the screen shows; the database does its own
// conversion, as numeric.
// True for what a rupee field may hold: digits and at most two decimals. A third decimal is
// refused rather than rounded away [invariant 1]. Number("4.855") is finite, so the forms
// used to accept it and Math.round quietly changed what was typed.
export const twoDecimals = (typed: string): boolean => /^\s*(\d+(\.\d{0,2})?|\.\d{1,2})\s*$/.test(typed);

export function rupeesToPaise(typed: string): number | null {
  const t = typed.trim();
  if (!/^\d{1,9}(\.\d{1,2})?$/.test(t)) return null;
  const [r, f = ""] = t.split(".");
  return Number(r) * 100 + Number(f.padEnd(2, "0"));
}

// Step by calendar months, clamping to the end of the target month -- what
// `date + interval '1 month'` does in Postgres, and what generate_series does
// cumulatively (31 Aug -> 30 Sep -> 30 Oct). Date.UTC(y, m, 31) does not clamp: it
// rolls 31 Aug over to 1 Oct, which skipped September in the Income sheet [0035].
export function addMonths(iso: string, n: number): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const eom = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  return new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth(), Math.min(d, eom)))
    .toISOString().slice(0, 10);
}

// The last Monday-to-Friday of the month an ISO date falls in; last_working_day() in
// SQL [0035]. Bank holidays are not modelled.
export function lastWorkingDay(iso: string): string {
  const [y, m] = iso.split("-").map(Number);
  const eom = new Date(Date.UTC(y, m, 0));
  const dow = eom.getUTCDay();               // 0 Sunday .. 6 Saturday
  eom.setUTCDate(eom.getUTCDate() - (dow === 6 ? 1 : dow === 0 ? 2 : 0));
  return eom.toISOString().slice(0, 10);
}

export function daysInclusive(fromIso: string, toIso: string): number {
  const p = (s: string) => {
    const [y, m, d] = s.slice(0, 10).split("-").map(Number);
    return Date.UTC(y, m - 1, d);
  };
  return Math.round((p(toIso) - p(fromIso)) / 86_400_000) + 1;
}

// Monday of the ISO week a date falls in, matching date_trunc('week', ...) in
// Postgres, which is where every week boundary in this schema is decided.
export function mondayOf(iso: string): string {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  const t = Date.UTC(y, m - 1, d);
  const dow = (new Date(t).getUTCDay() + 6) % 7;   // Mon = 0
  return new Date(t - dow * 86_400_000).toISOString().slice(0, 10);
}

// Last day of the calendar month a date falls in, as yyyy-mm-dd.
export function endOfMonth(iso: string): string {
  const [y, m] = iso.slice(0, 10).split("-").map(Number);
  return new Date(Date.UTC(y, m, 0)).toISOString().slice(0, 10);
}

// A timestamptz needs converting to IST for display, which is what these do.
//
// The formatters are constructed once and reused. toLocaleDateString with an options
// object builds a fresh Intl.DateTimeFormat on every call, and these run per row --
// three times over the whole ledger on the Expenses tab, plus once more for the day
// grouping. Measured over 2,000 rows that was 575 ms of blocking work per render, on a
// phone, for a screen whose only job is to show numbers. Hoisting the formatters is a
// ~26x saving and changes no output: verified identical across both horizon edges, a
// UTC-crossing 04:00 IST timestamp, and both a real and an invalid 29 February.
const istDateFmt = new Intl.DateTimeFormat("en-CA", {
  timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
});
const istTimeFmt = new Intl.DateTimeFormat("en-GB", {
  timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
});

export function istDate(ts: string): string {
  return istDateFmt.format(new Date(ts));
}

export function istTime(ts: string): string {
  return istTimeFmt.format(new Date(ts));
}
