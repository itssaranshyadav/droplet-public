// Date-validation table for /ingest, run without deploying or holding the token.
//
//   node scripts/ingest-date-test.mjs
//
// The three constants and both regexes are read out of the function source rather than
// retyped here, so this cannot drift from what is deployed: if someone widens the regex
// or moves a bound, the table is checked against the new value, not the old one.

import { readFileSync } from "node:fs";

const src = readFileSync("supabase/functions/ingest/index.ts", "utf8");

const grab = (name) => {
  const m = new RegExp(`const ${name} =\\s*(/[^\\n]*/);`).exec(src);
  if (!m) throw new Error(`could not find ${name} in the function source`);
  return eval(m[1]);
};
const ISO_ZONED = grab("ISO_ZONED");
const ISO_NAIVE = grab("ISO_NAIVE");

const bound = (name) => {
  const m = new RegExp(`const ${name} = ([^;]+);`).exec(src);
  if (!m) throw new Error(`could not find ${name}`);
  return eval(m[1]);
};
const MAX_AHEAD_MS = bound("MAX_AHEAD_MS");
const MAX_BEHIND_MS = bound("MAX_BEHIND_MS");

function realDate(y, m, d) {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[m - 1];
}

// Mirrors the handler's branch order exactly.
function validate(raw, now) {
  if (typeof raw !== "string") return "invalid_date";
  raw = raw.trim();
  const m = ISO_ZONED.exec(raw) ?? ISO_NAIVE.exec(raw);
  if (!m) return "invalid_date";
  if (!realDate(Number(m[1]), Number(m[2]), Number(m[3]))) return "invalid_date";
  if (Number(m[4]) > 23 || Number(m[5]) > 59) return "invalid_date";
  const stamped = ISO_ZONED.test(raw) ? raw : raw.replace(" ", "T") + "+05:30";
  const d = new Date(stamped);
  if (Number.isNaN(d.getTime())) return "invalid_date";
  const skew = d.getTime() - now;
  if (skew > MAX_AHEAD_MS) return "date_too_far_ahead";
  if (-skew > MAX_BEHIND_MS) return "date_too_far_behind";
  return d.toISOString();
}

const NOW = Date.parse("2026-08-28T12:00:00Z");
const CASES = [
  // The format the contract documents, and the ones a Shortcut plausibly emits.
  ["2026-08-25T13:04:00+05:30", "2026-08-25T07:34:00.000Z"],
  ["2026-08-28T10:00:00Z",      "2026-08-28T10:00:00.000Z"],
  ["2026-08-28T10:00:00+0530",  "2026-08-28T04:30:00.000Z"],
  ["2026-08-28T10:00Z",         "2026-08-28T10:00:00.000Z"],
  ["2026-08-28T10:00:00.123Z",  "2026-08-28T10:00:00.123Z"],
  ["2026-08-28 10:00:00Z",      "2026-08-28T10:00:00.000Z"],
  // No zone means IST, not UTC. Before this the row landed 5h30m late.
  ["2026-08-28T13:04:00",       "2026-08-28T07:34:00.000Z"],
  ["2026-08-28 13:04",          "2026-08-28T07:34:00.000Z"],
  // Early-morning IST crosses midnight in UTC. The old round-trip check rejected this.
  ["2026-08-28T01:00:00",       "2026-08-27T19:30:00.000Z"],
  // Rejected.
  ["Feb 30 2026",               "invalid_date"],
  ["2026-02-30T10:00:00Z",      "invalid_date"],
  ["2026-02-29T10:00:00Z",      "invalid_date"],   // 2026 is not a leap year
  ["2028-02-29T10:00:00+05:30", "date_too_far_ahead"], // real leap day, but far future
  ["2026-13-01T10:00:00Z",      "invalid_date"],
  ["2026-08-32T10:00:00Z",      "invalid_date"],
  ["2026-08-28T25:00:00Z",      "invalid_date"],
  ["2026-08-28T10:70:00Z",      "invalid_date"],
  ["2026-08-28",                "invalid_date"],
  ["",                          "invalid_date"],
  ["not a date",                "invalid_date"],
  ["2126-08-28T10:00:00Z",      "date_too_far_ahead"],
  ["2026-09-15T10:00:00Z",      "date_too_far_ahead"],
  ["2026-08-29T10:00:00Z",      "2026-08-29T10:00:00.000Z"],  // inside the 24h window
  ["2019-01-01T10:00:00Z",      "date_too_far_behind"],
  ["2024-01-01T10:00:00Z",      "2024-01-01T10:00:00.000Z"],
];

let pass = 0, fail = 0;
for (const [input, want] of CASES) {
  const got = validate(input, NOW);
  if (got === want) pass++;
  else { fail++; console.log(`FAIL  ${JSON.stringify(input)}\n        want ${want}\n        got  ${got}`); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
