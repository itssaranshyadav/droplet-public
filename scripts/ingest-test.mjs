// Exercises every reachable path of /ingest against the deployed function.
//
//   INGEST_URL=<test-endpoint> INGEST_TOKEN=<token> node scripts/ingest-test.mjs
//
// The token never leaves your machine -- it is read from the environment, sent only
// to your own endpoint, and never printed. Cases that need no token run either way,
// so the script still says something useful without it.
//
// 409 `duplicate` stays absent, but for a narrower reason than before. The endpoint now
// accepts an optional request_id and writes it to external_id, so the partial unique
// index CAN fire -- and when it does the retry is answered with 200 and
// `idempotent: true`, because the caller asked for one expense and one expense exists.
// 409 is reachable only if an external_id collides with one written by statement
// import, which nothing here can arrange.
//
// Passing cases insert real rows. Their ids are printed at the end so they can be
// deleted -- the ledger should not carry test spending.

const URL = process.env.INGEST_URL;
if (!URL) throw new Error("Set INGEST_URL to your own test project ingest endpoint.");
const ORIGIN = process.env.INGEST_TEST_ORIGIN ?? "http://localhost:5173";
const TOKEN = process.env.INGEST_TOKEN ?? "";

const json = (body, token = TOKEN) =>
  fetch(URL, {
    method: "POST",
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      "Content-Type": "application/json",
    },
    body,
  });

// Reused across the idempotency pair so both requests carry the same key.
const RETRY_KEY = "test-retry-" + Date.now();
const TEST_UPI = `ingest-test-${Date.now()}@test`;

const CASES = [
  // --- reachable without the token -----------------------------------------
  { n: "no Authorization header", tok: false, status: 401, err: "unauthorized",
    run: () => json(JSON.stringify({ amount: 10, category: "Food" }), "") },
  { n: "wrong bearer token", tok: false, status: 401, err: "unauthorized",
    run: () => json(JSON.stringify({ amount: 10, category: "Food" }), "not-the-token") },
  { n: "GET instead of POST", tok: false, status: 405, err: "method_not_allowed",
    run: () => fetch(URL) },

  // --- CORS. None of these write, and none need the token. -----------------
  //
  // Every write from the PWA was silently dead until the endpoint answered a
  // preflight: a POST carrying Authorization and Content-Type is always
  // preflighted, OPTIONS fell through to method_not_allowed with no
  // Access-Control-Allow-Origin, and the browser refused before sending. Safari
  // reports that as "Load failed", which names the transport and not the cause.
  //
  // Node does not enforce CORS, so these cannot catch it by failing the way a
  // browser would -- they assert on the headers directly instead. That is enough:
  // the header being present is exactly what the browser checks.
  //
  // The Shortcut is not a browser, sends no Origin, and is unaffected by any of
  // this, which is why the endpoint went so long without it and why nothing here
  // noticed until the app became a caller.
  { n: "CORS: preflight from the app's origin is answered", tok: false, status: 204,
    run: () => fetch(URL, { method: "OPTIONS", headers: {
      origin: ORIGIN,
      "access-control-request-method": "POST",
      "access-control-request-headers": "authorization,content-type",
    } }),
    also: (_b, res) => {
      const o = res.headers.get("access-control-allow-origin");
      const h = (res.headers.get("access-control-allow-headers") ?? "").toLowerCase();
      if (o !== ORIGIN) return `allow-origin was "${o}"`;
      if (!h.includes("authorization")) return `allow-headers missing authorization: "${h}"`;
      return null;
    } },

  { n: "CORS: an unknown origin gets no allow-origin", tok: false, status: 204,
    run: () => fetch(URL, { method: "OPTIONS", headers: {
      origin: "https://not-droplet.example",
      "access-control-request-method": "POST",
    } }),
    also: (_b, res) => res.headers.get("access-control-allow-origin") === null
      ? null
      : `allow-origin was sent to an unknown origin: "${res.headers.get("access-control-allow-origin")}"` },

  // A failure without CORS headers is unreadable to the browser, which reports a
  // CORS error instead of the message the endpoint took care to write -- so the
  // headers have to be on the error responses too, not just the happy path.
  { n: "CORS: an error response still carries the headers", tok: false, status: 401,
    err: "unauthorized",
    run: () => fetch(URL, { method: "POST", headers: {
      origin: ORIGIN,
      "content-type": "application/json",
      authorization: "Bearer not-the-token",
    }, body: JSON.stringify({ amount: 10, category: "Food" }) }),
    also: (_b, res) => res.headers.get("access-control-allow-origin") === ORIGIN
      ? null : "a 401 came back with no allow-origin; the browser cannot read it" },

  // --- everything below needs a valid token --------------------------------
  // Date validation. `new Date` accepts far more than ISO 8601 and silently rolls
  // impossible dates forward, so the endpoint pins the format and the range.
  { n: "occurred_at not ISO 8601", status: 400, err: "invalid_date",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", occurred_at: "Feb 30 2026" })) },
  { n: "occurred_at is a date with no time", status: 400, err: "invalid_date",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", occurred_at: "2026-08-28" })) },
  { n: "occurred_at hour out of range", status: 400, err: "invalid_date",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", occurred_at: "2026-08-28T25:00:00Z" })) },
  { n: "occurred_at is an impossible calendar date", status: 400, err: "invalid_date",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", occurred_at: "2026-02-30T10:00:00Z" })) },
  { n: "occurred_at years in the future", status: 400, err: "date_too_far_ahead",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", occurred_at: "2126-08-28T10:00:00Z" })) },
  { n: "occurred_at years in the past", status: 400, err: "date_too_far_behind",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", occurred_at: "2000-01-01T10:00:00Z" })) },
  { n: "request_id blank", status: 400, err: "invalid_request_id",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", request_id: "   " })) },
  { n: "request_id over 64 chars", status: 400, err: "invalid_request_id",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", request_id: "x".repeat(65) })) },

  { n: "body is not JSON", status: 400, err: "invalid_json", run: () => json("{ not json") },
  { n: "body is an array", status: 400, err: "invalid_json", run: () => json("[1,2,3]") },

  { n: "amount missing", status: 400, err: "invalid_amount",
    run: () => json(JSON.stringify({ category: "Food" })) },
  { n: "amount zero", status: 400, err: "invalid_amount",
    run: () => json(JSON.stringify({ amount: 0, category: "Food" })) },
  { n: "amount negative", status: 400, err: "invalid_amount",
    run: () => json(JSON.stringify({ amount: -50, category: "Food" })) },
  { n: "amount has 3 decimals", status: 400, err: "invalid_amount",
    run: () => json(JSON.stringify({ amount: 4.855, category: "Food" })) },
  { n: "amount sent as a string", status: 400, err: "invalid_amount",
    run: () => json(JSON.stringify({ amount: "100", category: "Food" })) },
  { n: "direction not debit/credit", status: 400, err: "invalid_amount",
    run: () => json(JSON.stringify({ amount: 10, category: "Food", direction: "sideways" })) },

  { n: "category does not exist", status: 400, err: "unknown_category",
    run: () => json(JSON.stringify({ amount: 10, category: "Nonsense" })),
    also: (b) => Array.isArray(b.valid_categories) && b.valid_categories.length > 0
      ? null : "expected valid_categories to be listed" },
  { n: "category is committed-only", status: 400, err: "committed_category",
    run: () => json(JSON.stringify({ amount: 100, category: "Rent" })) },

  { n: "my_share exceeds amount", status: 400, err: "share_exceeds_amount",
    run: () => json(JSON.stringify({ amount: 100, category: "Food", my_share: 200 })) },

  // --- the success paths. These write. -------------------------------------
  { n: "valid, and 4.85 stores as 485 not 484", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 4.85, category: "Food", note: "ingest-test" })),
    also: (b) => b.amount_minor === 485 ? null : `amount_minor was ${b.amount_minor}, expected 485` },
  { n: "valid with my_share below amount", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 100, category: "Food", my_share: 20, note: "ingest-test" })),
    also: (b) => b.amount_minor === 10000 && b.my_share_minor === 2000
      ? null : `got ${b.amount_minor}/${b.my_share_minor}, expected 10000/2000` },

  // Idempotency. These two run in order and must produce ONE row: the second is the
  // retry a double tap or a flaky connection creates. Without request_id the endpoint
  // cannot tell that retry from a second, genuine coffee -- which is why the key is
  // supplied by the caller rather than inferred from the values.
  { n: "request_id: first write lands", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 33, category: "Food", note: "ingest-test",
                                     request_id: RETRY_KEY })),
    also: (b) => { firstId = b.id; return b.idempotent ? "first write should not be idempotent" : null; } },
  { n: "request_id: retry returns the same row, no second charge", status: 200,
    run: () => json(JSON.stringify({ amount: 33, category: "Food", note: "ingest-test",
                                     request_id: RETRY_KEY })),
    also: (b) => b.idempotent !== true ? "expected idempotent: true"
                 : b.id !== firstId ? `retry created a new row ${b.id}, expected ${firstId}`
                 : null },

  // A timestamp with no zone is read as IST, not as the host's UTC. Sent as 13:04 it
  // must come back as 07:34Z. Before this it was stored as 13:04Z -- 18:34 IST, five
  // and a half hours out, which would put a late-evening expense into the wrong day and
  // occasionally the wrong week.
  { n: "occurred_at without a zone is read as IST", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 11, category: "Food", note: "ingest-test",
                                     occurred_at: isoLocalToday() })),
    also: (b) => b.occurred_at && new Date(b.occurred_at).toISOString().slice(11, 16) === "07:34"
      ? null : `occurred_at came back as ${b.occurred_at}, expected 07:34Z` },

  // --- UPI QR, the pay-and-log Shortcut [0048] -------------------------------
  // The payee is a made-up UPI ID per run, so the learned-category case starts clean.
  // Each run leaves one merchants row behind (named "ingest-test"); harmless, and the
  // printed transaction ids are still the only thing to delete.
  { n: "lookup without a QR is the menu, nothing else", status: 200,
    run: () => json(JSON.stringify({ lookup: true })),
    also: (b) => b.payee === null && b.amount === null && b.category === null
      && Array.isArray(b.categories) && b.categories[0] === "Food" && !b.categories.includes("Rent")
      ? null : `unexpected lookup: ${JSON.stringify(b)}` },
  { n: "lookup reads a bill QR's amount exactly", status: 200,
    run: () => json(JSON.stringify({ lookup: true, qr: "upi://pay?pa=shop@ybl&pn=Shop&am=120.5" })),
    also: (b) => b.payee === "Shop" && b.upi_id === "shop@ybl" && b.amount === 120.5
      ? null : `unexpected lookup: ${JSON.stringify(b)}` },
  { n: "lookup refuses something that is not a UPI QR", status: 400, err: "invalid_qr",
    run: () => json(JSON.stringify({ lookup: true, qr: "https://example.com/?pa=a@bb" })) },
  { n: "log refuses an amount the QR contradicts", status: 400, err: "amount_mismatch",
    run: () => json(JSON.stringify({ amount: 100, category: "Food",
                                     qr: "upi://pay?pa=shop@ybl&pn=Shop&am=120.50" })) },
  { n: "QR payment logs and returns the Google Pay link", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 12.5, category: "Groceries", note: "ingest-test",
                                     qr: `upi://pay?pa=${TEST_UPI}&pn=ingest-test` })),
    also: (b) => b.payee === "ingest-test"
      && b.pay_url === `gpay://upi/pay?pa=${TEST_UPI}&pn=ingest-test&cu=INR`
      ? null : `unexpected response: ${JSON.stringify(b)}` },
  { n: "the payee's category is offered first next time", status: 200,
    run: () => json(JSON.stringify({ lookup: true, qr: `upi://pay?pa=${TEST_UPI}&pn=ingest-test` })),
    also: (b) => b.category === "Groceries" && b.categories[0] === "Groceries"
      ? null : `learned category not offered first: ${JSON.stringify(b)}` },
  { n: "menu: exactly GPay, Log, Log on Splitwise", status: 200,
    run: () => json(JSON.stringify({ payees: true })),
    also: (b) => JSON.stringify(b.names) === JSON.stringify(["GPay", "Log", "Log on Splitwise"])
      ? null : `unexpected menu: ${JSON.stringify(b)}` },
  { n: "Log on Splitwise: bank untouched, opens nothing", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 14, category: "Food", note: "ingest-test",
                                     who: "Log on Splitwise", qr: "" })),
    also: (b) => b.affects_balance === false && !b.open_url && b.message === "Logged ₹14.00 · Food · on Splitwise"
      ? null : `unexpected response: ${JSON.stringify(b)}` },
  { n: "a QR's extra fields stay out of the Google Pay link", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 12.5, category: "Groceries", note: "ingest-test",
                                     qr: `upi://pay?pa=${TEST_UPI}&pn=ingest-test&mc=5411&mode=02&purpose=00&sign=abc` })),
    also: (b) => b.pay_url === `gpay://upi/pay?pa=${TEST_UPI}&pn=ingest-test&cu=INR`
      ? null : `unexpected link: ${JSON.stringify(b)}` },
  { n: "a QR that fixes its amount keeps it in the Google Pay link", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 12.5, category: "Groceries", note: "ingest-test",
                                     qr: `upi://pay?pa=${TEST_UPI}&pn=ingest-test&am=12.50` })),
    also: (b) => b.pay_url === `gpay://upi/pay?pa=${TEST_UPI}&pn=ingest-test&am=12.50&cu=INR`
      ? null : `unexpected link: ${JSON.stringify(b)}` },
  { n: "GPay: logs, and opens Google Pay's home to scan there", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 13, category: "Misc", note: "ingest-test",
                                     who: "GPay", qr: "", date: "" })),
    also: (b) => b.open_url === "gpay://" && b.message === "Logged ₹13.00 · Misc"
      ? null : `unexpected response: ${JSON.stringify(b)}` },
  { n: "Log with an earlier date: that day, now's time, named in the message", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 14, category: "Food", note: "ingest-test",
                                     who: "Log", qr: "", date: istDay(-2) })),
    also: (b) => {
      const want = istDay(-2);
      const got = new Date(new Date(b.occurred_at).getTime() + 330 * 60000).toISOString().slice(0, 10);
      return got === want && !b.open_url && b.message.startsWith("Logged ₹14.00 · Food · ")
        ? null : `unexpected response: ${JSON.stringify(b)}`;
    } },
  { n: "Log with today's date is now, no date in the message", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 14, category: "Food", note: "ingest-test",
                                     who: "Log", qr: "", date: istDay(0) })),
    also: (b) => b.message === "Logged ₹14.00 · Food"
      ? null : `unexpected response: ${JSON.stringify(b)}` },
  { n: "Log on Splitwise with an earlier date keeps the bank untouched", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 14, category: "Food", note: "ingest-test",
                                     who: "Log on Splitwise", qr: "", date: istDay(-1) })),
    also: (b) => b.affects_balance === false && b.message.startsWith("Logged ₹14.00 · Food · on Splitwise · ")
      ? null : `unexpected response: ${JSON.stringify(b)}` },
  { n: "a date after today is refused", status: 400, err: "date_too_far_ahead",
    run: () => json(JSON.stringify({ amount: 14, category: "Food", who: "Log", date: istDay(2) })) },
  { n: "a date that does not exist is refused", status: 400, err: "invalid_date",
    run: () => json(JSON.stringify({ amount: 14, category: "Food", who: "Log", date: "2026-02-30" })) },
  { n: "Without QR: logs, and opens Google Pay itself", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 13, category: "Misc", note: "ingest-test",
                                     who: "Without QR", qr: "" })),
    also: (b) => b.open_url === "gpay://" && b.message === "Logged ₹13.00 · Misc"
      ? null : `unexpected response: ${JSON.stringify(b)}` },
  { n: "Just log: logs, opens nothing, says so", status: 200, writes: true,
    run: () => json(JSON.stringify({ amount: 14, category: "Food", note: "ingest-test",
                                     who: "Just log", qr: "" })),
    also: (b) => !("open_url" in b) && b.message === "Logged ₹14.00 · Food"
      ? null : `unexpected response: ${JSON.stringify(b)}` },
  { n: "a failure carries a message the Shortcut can show", status: 400, err: "invalid_amount",
    run: () => json(JSON.stringify({ amount: 0, category: "Food", who: "Just log" })),
    also: (b) => b.message === "Not saved: invalid_amount" ? null : `message: ${b.message}` },
];

// The IST day `offset` days from today, YYYY-MM-DD: what the Shortcut's date picker sends.
function istDay(offset) {
  return new Date(Date.now() + (5 * 60 + 30) * 60000 + offset * 86400000).toISOString().slice(0, 10);
}

// Today's date with a fixed 13:04 local wall time and no zone at all.
function isoLocalToday() {
  const ist = new Date(Date.now() + (5 * 60 + 30) * 60000);
  return ist.toISOString().slice(0, 10) + "T13:04:00";
}

let firstId = null;

if (!TOKEN) {
  console.log("INGEST_TOKEN not set — running only the cases that need no token.\n");
}

let pass = 0, fail = 0, skipped = 0;
const created = [];

for (const c of CASES) {
  if (c.tok !== false && !TOKEN) { skipped++; continue; }
  let res, body;
  try {
    res = await c.run();
    body = await res.json().catch(() => ({}));
  } catch (e) {
    console.log(`FAIL  ${c.n}\n        request threw: ${e.message}`);
    fail++;
    continue;
  }

  const problems = [];
  if (res.status !== c.status) problems.push(`status ${res.status}, expected ${c.status}`);
  if (c.err && body.error !== c.err) problems.push(`error "${body.error}", expected "${c.err}"`);
  // `also` gets the response as well as the body: the CORS cases assert on headers,
  // and a preflight has no body at all.
  const extra = c.also ? c.also(body, res) : null;
  if (extra) problems.push(extra);

  if (problems.length) { fail++; console.log(`FAIL  ${c.n}\n        ${problems.join("\n        ")}`); }
  else { pass++; console.log(`PASS  ${c.n}`); }

  if (c.writes && body.id) created.push(body.id);
}

console.log(`\n${pass} passed, ${fail} failed${skipped ? `, ${skipped} skipped (no token)` : ""}`);
if (created.length) {
  console.log(`\nRows created by the passing cases — delete these:\n  ${created.join("\n  ")}`);
}
