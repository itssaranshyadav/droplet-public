// Regression guard for the Splitwise reading's clock, closed 18 Oct 2026 [0042].
//
//   node scripts/reading-clock-test.mjs
//
// saveSplitwise used to upsert the snapshot itself and stamp it `taken_at: new
// Date().toISOString()` -- the phone's clock -- while everything the position compares
// that against (a row's created_at, an adjustment's adjusted_at) is stamped by the
// server's. A phone a few seconds behind put a reading before a change it was actually
// taken after, and the change counted twice: delete a wrong row, save the reading
// straight away, and the position moved a second time. The reading is now saved by the
// database function save_splitwise_reading, which parses the figure, re-reads the
// derivation, and dates and stamps the reading with its own clock.
//
// This reads the function out of the source rather than retyping it, the same idiom as
// occurred-at-offset-test.mjs, so it fails the moment the app starts choosing the time
// again -- which nothing else would notice: the database accepts any taken_at it is given,
// and the position is only wrong by the size of the skew.

import { readFileSync } from "node:fs";

// Line endings normalised: a Windows checkout is CRLF and the function end is found by "\n}\n".
const read = (f) => readFileSync(f, "utf8").replace(/\r\n/g, "\n");
const api = read("src/api.ts");
// The Splitwise sheet moved out of Position.tsx with the wallet [0043].
const position = read("src/AccountSheets.tsx");

// The body of saveSplitwise: from its signature to the closing brace at column 0.
const start = api.indexOf("export async function saveSplitwise");
const end = start < 0 ? -1 : api.indexOf("\n}\n", start);
const body = start < 0 || end < 0 ? "" : api.slice(start, end + 3);

const CHECKS = [
  [body.length > 0, "src/api.ts still defines saveSplitwise"],
  [/supabase\s*\.rpc\(\s*"save_splitwise_reading"/.test(body),
   "saveSplitwise calls the save_splitwise_reading database function"],
  [!/taken_at|as_of/.test(body),
   "saveSplitwise does not write taken_at or as_of -- the server stamps both"],
  [!/Date\b/.test(body),
   "saveSplitwise does not read the phone's clock at all"],
  [!/asset_snapshots/.test(body),
   "saveSplitwise does not write the snapshot table itself"],
  [/saveSplitwise\(\s*value\.trim\(\)\s*\)/.test(position),
   "the Splitwise sheet hands over the figure as typed, not a float"],
];

let pass = 0, fail = 0;
for (const [ok, label] of CHECKS) {
  if (ok) pass++;
  else { fail++; console.log(`FAIL  ${label}`); }
}
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
