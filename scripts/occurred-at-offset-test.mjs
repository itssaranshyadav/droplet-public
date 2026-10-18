// Regression guard for the "post now" / "log at a time" timestamp bug fixed 4 Sep 2026.
//
//   node scripts/occurred-at-offset-test.mjs
//
// Four call sites build occurred_at from an IST wall-clock <input type="time"> by
// concatenating a date and a time with no zone marker, then insert it via supabase-js
// directly -- bypassing /ingest, whose own naive-string handling is exercised by
// ingest-date-test.mjs. The database session timezone is UTC (`show timezone` returns
// UTC), so a naive string is parsed as UTC: an IST time like 14:11 was stored as
// 14:11 UTC, 5h30m later than intended. Landing after the true now() meant [FIX-6]
// silently dropped the row from v_account_balance -- the money posted, the balance
// did not move.
//
// The fourth, logPotPayment [0027], builds its string in api.ts rather than in a
// sheet, and only when the payment is backdated -- today is left to the column
// default. The offset matters for exactly the same reason: it is inserted through
// supabase-js, not /ingest.
//
// AddSheet briefly held a fifth, for one-offs. That toggle moved to
// AddCommitmentSheet [17 Sep 2026], which already builds its occurredAt from an
// <input type="time"> and is checked above, so the site went with it.
//
// Same idiom as ingest-date-test.mjs: read the fix out of the source rather than
// retype it, so this fails the moment any of the four loses its offset again.

import { readFileSync } from "node:fs";

const CHECKS = [
  ["src/CommitmentsSheet.tsx",
   /occurredAt = `\$\{istDate\([^`]*\)\}T\$\{postTime\}:00\+05:30`/,
   "the Post now button's occurredAt (passed to change_planned_amount)"],
  ["src/CommitmentsSheet.tsx",
   /occurredAt = postNow \? `\$\{dueDate\}T\$\{time\}:00\+05:30` : undefined/,
   "addCommittedExpense's postNow occurredAt"],
  ["src/IncomeSheet.tsx",
   /occurredAt: `\$\{date\}T\$\{time\}:00\+05:30`/,
   "logIncomeReceived's occurredAt"],
  ["src/api.ts",
   /occurred_at: `\$\{date\}T12:00:00\+05:30`/,
   "logPotPayment's backdated occurred_at"],
];

let pass = 0, fail = 0;
for (const [file, pattern, label] of CHECKS) {
  const src = readFileSync(file, "utf8");
  if (pattern.test(src)) pass++;
  else { fail++; console.log(`FAIL  ${label} (${file}) is missing the +05:30 offset`); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
