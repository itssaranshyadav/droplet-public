// POST /functions/v1/ingest — the only write path for discretionary spend.
//
// Built against docs/ingest-contract.md. The Shortcut is built against that file too,
// not against this implementation; where the two disagree the contract wins.
//
// Two invariants this file owns:
//   * Rupees on the wire, paise in the database. Conversion happens HERE, server-side,
//     because 4.85 * 100 is 484.99999999999994 in IEEE-754 and the Shortcut cannot do
//     reliable integer arithmetic.
//   * Everything written here is discretionary by construction: source is 'shortcut'
//     or 'app', never a commitment link. A trigger enforces that. We reject first so
//     the caller gets a readable 400 instead of a 500 surfacing out of the trigger.
//
// Two callers, two credentials. The Shortcut presents INGEST_TOKEN, which is a shared
// secret it can hold because it never reaches a browser. The PWA cannot hold that
// token -- anything the bundle knows, every visitor knows -- so it presents the signed-
// in user's Supabase JWT instead and the function verifies it. Same validation, same
// rounding, same trigger; only the source column differs, so the ledger records which
// path a row came in on.

import { createClient } from "jsr:@supabase/supabase-js@2";

// Every row the Shortcut or the app logs leaves the spending account: the one active
// account with role = 'spending' [0043]. It was looked up by its name, which a second
// account made fragile -- the name is a label, the role is the fact.
const ACCOUNT_ROLE = "spending";

/* CORS. Needed the moment the PWA became a caller.
   ──────────────────────────────────────────────────────────────────────────
   The Shortcut never needed any of this -- it is not a browser, so it sends no
   Origin and asks for no preflight. The PWA does both, and a POST carrying
   Authorization and Content-Type is always preflighted, so an OPTIONS that fell
   through to `method_not_allowed` meant every write from the app failed before
   the request was sent. In Safari that surfaces as "Load failed", which names
   the transport rather than the cause and sends you looking at the wrong layer.

   Allowlisted rather than `*`. The bearer token is the real boundary and a JWT
   in this origin's storage is not readable by another site, so `*` would not
   actually expose anything -- but there is no reason for an arbitrary page to be
   able to talk to this endpoint at all, and echoing a known origin costs one
   comparison. Unknown origins get no CORS header and the browser refuses,
   while non-browser callers are unaffected because they send no Origin. */
// Your own app origins, comma-separated, in the function's ALLOWED_ORIGINS secret.
const ALLOWED_ORIGINS = new Set(
  (Deno.env.get("ALLOWED_ORIGINS") ?? "http://localhost:5173,http://127.0.0.1:5173")
    .split(",").map((origin) => origin.trim()).filter(Boolean),
);

function corsHeaders(origin: string | null): Record<string, string> {
  if (!origin || !ALLOWED_ORIGINS.has(origin)) return {};
  return {
    "access-control-allow-origin": origin,
    "access-control-allow-methods": "POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "access-control-max-age": "86400",
    // Caches must not serve one origin's response to another.
    vary: "Origin",
  };
}
const MAX_NOTE = 200;

// occurred_at bounds. A tap is always about now or the recent past, so the only reason
// to see a date years out is a typo -- and a typo lands the row in a future week where
// it silently consumes an allowance you have not reached yet. One day ahead absorbs
// clock skew between the phone and the server without admitting "2126".
const MAX_AHEAD_MS = 24 * 60 * 60 * 1000;
const MAX_BEHIND_MS = 5 * 365 * 24 * 60 * 60 * 1000;

// Strict ISO 8601 only. `new Date()` will happily read "Feb 30 2026" and hand back
// 2 March, which is a silently wrong date rather than a rejected one.
//
// The zone is optional, and a missing one means IST. That is not leniency for its own
// sake: without a zone `new Date()` reads the string as LOCAL time, this function runs
// on a UTC host, and "2026-08-25T13:04:00" from a phone in Delhi was being stored as
// 13:04 UTC -- 18:34 IST, five and a half hours out, silently. Every boundary in this
// schema is IST, so IST is the only defensible reading of a bare local timestamp.
const ISO_ZONED =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})$/;
const ISO_NAIVE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(:\d{2}(\.\d{1,6})?)?$/;

// Calendar validity, checked on the supplied digits rather than by round-tripping the
// parsed instant. A round-trip comparison cannot tell "the date does not exist" from
// "the zone moved it across midnight", so it rejects legitimate early-morning IST
// entries.
function realDate(y: number, m: number, d: number): boolean {
  if (m < 1 || m > 12 || d < 1) return false;
  const leap = (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return d <= days[m - 1];
}

// Set per request, so every response -- including the failures -- carries the
// headers. A 400 without them is unreadable to the browser, which reports a CORS
// error instead of the message the endpoint took care to write.
let CORS: Record<string, string> = {};

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...CORS },
  });

// Always JSON, never an HTML error page — the Shortcut cannot parse HTML.
// `message` is what the pay-and-log Shortcut shows when nothing is to be opened [0048]:
// on a failure it is the only thing on screen, so it names the error.
const fail = (status: number, error: string, extra?: Record<string, unknown>) =>
  json(status, { ok: false, error, message: `Not saved: ${error}`, ...(extra ?? {}) });

// Constant-time comparison. A naive === leaks length and prefix through timing.
// Deno exposes crypto.subtle.timingSafeEqual; where it is absent we compare SHA-256
// digests instead, which are fixed-length and so constant-time by construction.
async function tokenMatches(presented: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const a = enc.encode(presented);
  const b = enc.encode(expected);
  const subtle = crypto.subtle as unknown as {
    timingSafeEqual?: (x: ArrayBufferView, y: ArrayBufferView) => boolean;
  };
  if (typeof subtle.timingSafeEqual === "function") {
    return a.byteLength === b.byteLength && subtle.timingSafeEqual(a, b);
  }
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", a),
    crypto.subtle.digest("SHA-256", b),
  ]);
  const x = new Uint8Array(ha);
  const y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

// Is this bearer a signed-in user rather than the shared secret?
//
// getUser() is asked with the anon key and the presented token, so verification happens
// against the auth server rather than by decoding the JWT here -- which means a revoked
// or expired session fails even though its signature is still valid. Costs one round
// trip, on the browser's path only.
//
// Any thrown error is a false, not a 500: an auth server that is unreachable must not
// become an open door.
async function isLiveSession(token: string): Promise<boolean> {
  try {
    const anon = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_ANON_KEY")!,
      { auth: { persistSession: false, autoRefreshToken: false } },
    );
    const { data, error } = await anon.auth.getUser(token);
    return !error && !!data.user;
  } catch (e) {
    console.error("session check failed", e);
    return false;
  }
}

// Rupees -> paise. Returns null for anything that is not a positive number with at
// most two decimal places. The tolerance absorbs the IEEE-754 error in v * 100
// without admitting a genuine third decimal place: 4.85 passes, 4.855 does not.
function toPaise(v: unknown): number | null {
  const p = toPaiseAllowingZero(v);
  return p === null || p === 0 ? null : p;
}

// Same parse, zero permitted. Only my_share may be zero, and it means "this moved money
// but none of it was my spending" -- settling up with a friend. The amount itself can
// never be zero: a transaction of nothing is a typo, and `check (amount_minor > 0)`
// would reject it anyway.
function toPaiseAllowingZero(v: unknown): number | null {
  if (typeof v !== "number" || !Number.isFinite(v) || v < 0) return null;
  const paise = Math.round(v * 100);
  if (Math.abs(v * 100 - paise) > 1e-6) return null;
  if (!Number.isSafeInteger(paise) || paise < 0) return null;
  // A ceiling, so a mistyped extra zero cannot write a figure no spending ever reaches:
  // one crore of rupees, in paise.
  if (paise > MAX_PAISE) return null;
  return paise;
}
const MAX_PAISE = 1_000_000_000;

/* UPI QR codes [0048].
   ──────────────────────────────────────────────────────────────────────────
   The pay-and-log Shortcut scans a QR, sends its text here, and opens the link this
   endpoint hands back. Parsing happens HERE rather than in the Shortcut for the same
   reason the paise conversion does: one place, testable, and Shortcuts has no real
   string handling.

   A UPI QR is `upi://pay?pa=<upi id>&pn=<name>[&am=<amount>][&cu=INR][&...]`. `pa` is
   the payee and the key a merchant is remembered by; `pn` is a display name; `am` is
   present on a shop's bill QR and absent on a personal one.

   The Google Pay link is the QR text with `upi://` replaced by `gpay://upi/`, and the
   amount appended when the QR had none. That exact shape was tested on the phone
   (13 Dec 2026): Google Pay opened with the payee and ₹1 filled in, and the payment
   went through. The rest of the QR is passed through untouched rather than rebuilt,
   so nothing a merchant's QR carries (mc, tr, tn, sign) is re-encoded or dropped. */
const MAX_QR = 1000;
const UPI_ID = /^[a-z0-9._-]{1,256}@[a-z0-9.-]{2,64}$/;
const RUPEES_TEXT = /^\d{1,7}(\.\d{1,2})?$/;

// Open Google Pay's home screen and scan the QR there [16 Dec 2026, by request]. A
// payment whose amount arrives in a link to a person is refused by Google Pay ("UPI limit
// reached"), and a QR scanned in the Shortcut and scanned again in Google Pay is two
// scans, so the Shortcut no longer scans at all: amount, category, log, then Google Pay.
// "Without QR" and "Scan QR" are the names it replaced (16 Dec 2026), still accepted
// from an older Shortcut: Without QR does exactly what GPay does, Scan QR with a QR
// still gets the payee link.
const GPAY = "GPay";
const SOMEONE_NEW = "Without QR";
const SCAN_QR = "Scan QR";
// Paid inside another app (Zomato, Swiggy, Blinkit): log only, open nothing. Called
// "Just log" until 14 Dec 2026; the old name is still accepted from an older Shortcut.
const JUST_LOG = "Log";
const JUST_LOG_OLD = "Just log";
// Logged as a bill someone else paid [14 Dec 2026, by request]: the amount is your share,
// the bank does not move and what you're owed falls by it -- the row Add expense writes
// for "Someone else paid" [0012]. Opens nothing. The share is corrected in the app later
// if the figure typed was the whole bill.
const ON_SPLITWISE = "Log on Splitwise";

// The order the Shortcut's menu has always used [ingest-contract.md].
const MENU_ORDER = ["Food", "Commute", "Travel", "Groceries", "Shopping", "Health", "Misc"];

type UpiQr = {
  upiId: string;
  name: string | null;
  amountMinor: number | null; // the QR's own amount, when it carries one
  raw: string;
};

// Exact paise from the QR's own text. `am` is already a string, so there is no reason
// to pass it through a float at all.
function rupeesTextToPaise(s: string): number | null {
  if (!RUPEES_TEXT.test(s)) return null;
  const [whole, frac = ""] = s.split(".");
  const paise = Number(whole) * 100 + Number(frac.padEnd(2, "0"));
  return paise > 0 && paise <= MAX_PAISE ? paise : null;
}

function paiseToRupeesText(p: number): string {
  return `${Math.floor(p / 100)}.${String(p % 100).padStart(2, "0")}`;
}

// null: not a UPI payment QR. Throws nothing; the caller turns null into invalid_qr.
function parseUpiQr(v: unknown): UpiQr | null {
  if (typeof v !== "string") return null;
  const raw = v.trim();
  if (!raw || raw.length > MAX_QR) return null;
  if (!/^upi:\/\/pay\?/i.test(raw)) return null;

  const params = new URLSearchParams(raw.slice(raw.indexOf("?") + 1));
  const upiId = (params.get("pa") ?? "").trim().toLowerCase();
  if (!UPI_ID.test(upiId)) return null;

  const name = (params.get("pn") ?? "").trim().slice(0, 100) || null;

  // An empty `am=` is a QR with no amount. A present, malformed one is refused: guessing
  // would put one figure in the ledger and another in Google Pay.
  const am = (params.get("am") ?? "").trim();
  let amountMinor: number | null = null;
  if (am) {
    amountMinor = rupeesTextToPaise(am);
    if (amountMinor === null) return null;
  }
  return { upiId, name, amountMinor, raw };
}

// The merchant row for a scanned payee, found by UPI ID, with this payment's category
// remembered as its default. Returns its id.
//
// `merchants.name` is unique, and display names are not: two friends can both be
// "Rahul K". A new payee whose name is taken by a merchant named by hand (no UPI ID)
// claims that row; one whose name is taken by a different UPI ID is stored under
// "name (upi id)", so neither payee's learned category overwrites the other's.
// deno-lint-ignore no-explicit-any
async function rememberPayee(db: any, qr: UpiQr, categoryId: string): Promise<string> {
  const { data: byUpi, error: e1 } = await db
    .from("merchants").select("id").eq("upi_id", qr.upiId).maybeSingle();
  if (e1) throw e1;
  if (byUpi) {
    const { error } = await db
      .from("merchants").update({ default_category_id: categoryId }).eq("id", byUpi.id);
    if (error) throw error;
    return byUpi.id;
  }

  const name = qr.name ?? qr.upiId;
  const { data: byName, error: e2 } = await db
    .from("merchants").select("id, upi_id").eq("name", name).maybeSingle();
  if (e2) throw e2;
  if (byName && byName.upi_id === null) {
    const { error } = await db
      .from("merchants")
      .update({ upi_id: qr.upiId, default_category_id: categoryId })
      .eq("id", byName.id);
    if (error) throw error;
    return byName.id;
  }

  const finalName = byName ? `${name} (${qr.upiId})`.slice(0, 100) : name;
  const { data: created, error: e3 } = await db
    .from("merchants")
    .insert({ name: finalName, upi_id: qr.upiId, default_category_id: categoryId })
    .select("id")
    .single();
  if (e3) throw e3;
  return created.id;
}

// A QR-shaped string for a payee Droplet already knows, so a picked name goes through
// exactly the same path as a scan.
function payeeQr(name: string, upiId: string): string {
  return `upi://pay?pa=${upiId}&pn=${encodeURIComponent(name)}`;
}

// What the Shortcut is paying, as QR text, or null for none. A scanned `qr` wins. Otherwise
// `who`, the name picked from the payee list: a known payee becomes its QR; Scan QR,
// Without QR and Just log carry none. The Shortcut sends both every time, one of them
// empty, which keeps it free of branches.
// deno-lint-ignore no-explicit-any
async function qrTextFor(db: any, body: Record<string, unknown>): Promise<unknown> {
  if (body.qr !== undefined && body.qr !== null && body.qr !== "") return body.qr;
  const who = typeof body.who === "string" ? body.who.trim() : "";
  if (!who || [GPAY, SCAN_QR, SOMEONE_NEW, JUST_LOG, JUST_LOG_OLD, ON_SPLITWISE].includes(who)) return null;
  const { data, error } = await db
    .from("merchants").select("name, upi_id").eq("name", who.slice(0, 100))
    .not("upi_id", "is", null).maybeSingle();
  if (error) throw error;
  return data ? payeeQr(data.name, data.upi_id) : null;
}

// The link carries the payee and the name, and the amount only when the QR itself fixed
// one [15 Dec 2026]. Two shapes failed on the phone, both opening Google Pay with the name
// and amount filled in and then refusing:
//   - the QR passed through whole with an amount appended (until 14 Dec): a real QR
//     carries `mode`, `sign`, `aid`, `purpose`, merchant codes, and adding an amount to a
//     signed one makes a request that no longer matches its signature;
//   - pa, pn, am and cu alone (14 Dec): a plain personal QR (pa, pn, aid) for ₹130 came
//     back "UPI limit reached". Google Pay caps a person-to-person payment whose amount
//     arrived in a link; ₹1 had gone through on 13 Dec, ₹130 did not.
// So for a QR with no amount of its own the amount is typed in Google Pay, as it would be
// after scanning there. The ledger still holds the amount typed in the Shortcut.
function googlePayUrl(qr: UpiQr): string {
  const pn = qr.name ?? qr.upiId;
  return "gpay://upi/pay?pa=" + encodeURIComponent(qr.upiId).replace(/%40/g, "@") +
    "&pn=" + encodeURIComponent(pn) +
    (qr.amountMinor !== null ? "&am=" + paiseToRupeesText(qr.amountMinor) : "") +
    "&cu=INR";
}

// "14 Dec" for a YYYY-MM-DD day, for the Shortcut's message.
function shortDay(day: string): string {
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${Number(day.slice(8, 10))} ${months[Number(day.slice(5, 7)) - 1]}`;
}

// The names of the fields a scanned QR carried, never their values, so a payment Google
// Pay declines can be matched against what its QR looked like.
function qrFieldNames(raw: string): string {
  const q = raw.indexOf("?");
  return [...new URLSearchParams(raw.slice(q + 1)).keys()].join(",");
}

Deno.serve(async (req: Request): Promise<Response> => {
  CORS = corsHeaders(req.headers.get("origin"));

  // Preflight. Answered before the token check on purpose: a preflight carries no
  // Authorization header -- the browser strips it -- so requiring one here would
  // fail every browser write with a 401 that no code could ever fix.
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

  if (req.method !== "POST") return fail(405, "method_not_allowed");

  // ── 1. Credentials. Never touch the database before this passes. ──────────
  //
  // The shared secret is tried first and compared in constant time. Only if it does
  // not match do we spend a round trip asking the auth server whether the bearer is a
  // live session -- so the Shortcut's path stays a single local comparison, and the
  // slower check is the one the browser pays for.
  const expected = Deno.env.get("INGEST_TOKEN");
  if (!expected) {
    console.error("INGEST_TOKEN is not set in the function environment");
    return fail(500, "internal");
  }
  const auth = req.headers.get("authorization") ?? "";
  const presented = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  if (!presented) return fail(401, "unauthorized");

  let source = "shortcut";
  if (!(await tokenMatches(presented, expected))) {
    if (!(await isLiveSession(presented))) return fail(401, "unauthorized");
    source = "app";
  }

  // ── 2. Shape. ─────────────────────────────────────────────────────────────
  // A body that will not parse is its own failure, not an amount problem. Reporting it
  // as invalid_amount sends you hunting the number when the fault is the envelope --
  // which is exactly what happened the first time PowerShell stripped the quotes out
  // of a curl payload and the endpoint blamed the amount.
  let body: Record<string, unknown>;
  try {
    const parsed = await req.json();
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return fail(400, "invalid_json");
    }
    body = parsed as Record<string, unknown>;
  } catch {
    return fail(400, "invalid_json");
  }

  // The bearer token authenticated the caller; the service key authorises the write.
  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

  // ── The Shortcut's menu [0048]. Reads only. ──────────────────────────────────
  // Three entries, served from here so the Shortcut's first screen needs no menu block of
  // its own: GPay (log, then Google Pay's home to scan there), Log (paid inside another
  // app) and Log on Splitwise (someone else paid; your share, bank untouched). Scan QR and
  // Without QR were the first two until 16 Dec 2026. Until 14 Dec 2026 the people and shops paid most recently by QR
  // sat between Scan QR and Without QR; they were taken out by request. A payee name sent
  // as `who` still resolves through qrTextFor, so an older Shortcut keeps working. `qrs`
  // stays in the reply, empty, for the same reason.
  if (body.payees === true) {
    return json(200, { ok: true, names: [GPAY, JUST_LOG, ON_SPLITWISE], qrs: {} });
  }

  // ── Lookup [0048]. Reads only. ─────────────────────────────────────────────
  // What the pay-and-log Shortcut needs before it asks you anything: who the QR pays,
  // whether the QR already fixes the amount, and the category menu with this payee's
  // last category first. Without a QR (paying a contact by number) it is just the menu.
  if (body.lookup === true) {
    try {
      let qr: UpiQr | null = null;
      const qrText = await qrTextFor(db, body);
      if (qrText !== null) {
        qr = parseUpiQr(qrText);
        if (!qr) return fail(400, "invalid_qr");
      }
      const { data: cats, error: cErr } = await db
        .from("categories")
        .select("name")
        .eq("discretionary_allowed", true)
        .eq("kind", "expense");
      if (cErr) throw cErr;
      const names = (cats ?? []).map((c: { name: string }) => c.name);
      // Menu order first, then anything added to the table since, alphabetically.
      let menu = [
        ...MENU_ORDER.filter((n) => names.includes(n)),
        ...names.filter((n) => !MENU_ORDER.includes(n)).sort(),
      ];

      let learned: string | null = null;
      if (qr) {
        const { data: m, error: mErr } = await db
          .from("merchants")
          .select("categories:default_category_id(name, discretionary_allowed)")
          .eq("upi_id", qr.upiId)
          .maybeSingle();
        if (mErr) throw mErr;
        const c = (m?.categories ?? null) as { name: string; discretionary_allowed: boolean } | null;
        if (c && c.discretionary_allowed && menu.includes(c.name)) {
          learned = c.name;
          menu = [learned, ...menu.filter((n) => n !== learned)];
        }
      }

      return json(200, {
        ok: true,
        payee: qr ? (qr.name ?? qr.upiId) : null,
        upi_id: qr?.upiId ?? null,
        // Rupees, as a number, exactly as the QR fixed it -- or null: ask for one.
        amount: qr && qr.amountMinor !== null ? qr.amountMinor / 100 : null,
        category: learned,
        categories: menu,
      });
    } catch (e) {
      console.error("lookup failed:", e instanceof Error ? e.message : String(e));
      return fail(500, "internal");
    }
  }

  const amountMinor = toPaise(body.amount);
  if (amountMinor === null) return fail(400, "invalid_amount");

  let shareMinor = amountMinor;
  if (body.my_share !== undefined && body.my_share !== null) {
    const s = toPaiseAllowingZero(body.my_share);
    if (s === null) return fail(400, "invalid_amount");
    if (s > amountMinor) return fail(400, "share_exceeds_amount");
    shareMinor = s;
  }

  const categoryName = typeof body.category === "string" ? body.category.trim() : "";
  if (!categoryName) return fail(400, "unknown_category");

  const direction = body.direction === undefined || body.direction === null
    ? "debit"
    : body.direction;
  if (direction !== "debit" && direction !== "credit") return fail(400, "invalid_amount");

  let note: string | null = null;
  if (body.note !== undefined && body.note !== null) {
    if (typeof body.note !== "string") return fail(400, "invalid_amount");
    note = body.note.trim().slice(0, MAX_NOTE) || null;
  }

  let occurredAt: string | null = null;
  if (body.occurred_at !== undefined && body.occurred_at !== null) {
    if (typeof body.occurred_at !== "string") return fail(400, "invalid_date");
    const raw = body.occurred_at.trim();
    const m = ISO_ZONED.exec(raw) ?? ISO_NAIVE.exec(raw);
    if (!m) return fail(400, "invalid_date");
    if (!realDate(Number(m[1]), Number(m[2]), Number(m[3]))) return fail(400, "invalid_date");
    if (Number(m[4]) > 23 || Number(m[5]) > 59) return fail(400, "invalid_date");

    // No zone means IST, spelled out rather than left to the host's locale.
    const stamped = ISO_ZONED.test(raw) ? raw : raw.replace(" ", "T") + "+05:30";
    const d = new Date(stamped);
    if (Number.isNaN(d.getTime())) return fail(400, "invalid_date");

    const skew = d.getTime() - Date.now();
    if (skew > MAX_AHEAD_MS) return fail(400, "date_too_far_ahead");
    if (-skew > MAX_BEHIND_MS) return fail(400, "date_too_far_behind");
    occurredAt = d.toISOString();
  }

  // `date`, a day picked in the Shortcut for Log and Log on Splitwise [16 Dec 2026]:
  // YYYY-MM-DD, IST. Today, or empty, is now. An earlier day keeps the current IST time of
  // day, as moving a row in the app does [0049]. A later day is refused: it would be
  // charged to a week not yet lived [0005]. `occurred_at`, when sent, wins.
  let pickedDay: string | null = null;
  if (!occurredAt && body.date !== undefined && body.date !== null && body.date !== "") {
    if (typeof body.date !== "string") return fail(400, "invalid_date");
    const dm = /^(\d{4})-(\d{2})-(\d{2})$/.exec(body.date.trim());
    if (!dm || !realDate(Number(dm[1]), Number(dm[2]), Number(dm[3]))) {
      return fail(400, "invalid_date");
    }
    const day = `${dm[1]}-${dm[2]}-${dm[3]}`;
    const istNow = new Date(Date.now() + 330 * 60 * 1000).toISOString();
    const today = istNow.slice(0, 10);
    if (day > today) return fail(400, "date_too_far_ahead");
    if (day < today) {
      const d = new Date(`${day}T${istNow.slice(11, 19)}+05:30`);
      if (Date.now() - d.getTime() > MAX_BEHIND_MS) return fail(400, "date_too_far_behind");
      occurredAt = d.toISOString();
      pickedDay = day;
    }
  }

  // Idempotency. Optional and caller-supplied: two identical coffees on the same day are
  // two real expenses and must stay two rows, so the endpoint cannot dedupe by looking
  // at the values. A request_id makes the *retry* distinguishable from the second
  // coffee. Without one the behaviour is exactly as before.
  let requestId: string | null = null;
  if (body.request_id !== undefined && body.request_id !== null) {
    if (typeof body.request_id !== "string") return fail(400, "invalid_request_id");
    const trimmed = body.request_id.trim();
    if (!trimmed || trimmed.length > 64) return fail(400, "invalid_request_id");
    requestId = trimmed;
  }

  // False means the money did not move the spending account. Legal on both directions
  // [0014]: a debit someone else paid, where the spend is still yours; and a credit
  // handed back to you in cash, where what you are owed falls but no tracked account
  // changed. 0012 rejected the second and was wrong to -- the money arrives, it just
  // does not arrive here.
  let affectsBalance = true;
  if (body.affects_balance !== undefined && body.affects_balance !== null) {
    if (typeof body.affects_balance !== "boolean") return fail(400, "invalid_amount");
    affectsBalance = body.affects_balance;
  }
  const onSplitwise = body.who === ON_SPLITWISE;
  if (onSplitwise) {
    if (direction !== "debit") return fail(400, "invalid_amount");
    affectsBalance = false;
  }

  // Whether an incoming payment is someone squaring up what they owed you [0015].
  // A credit that is not a settlement -- a stipend, a gift, a reimbursement for
  // something never split -- moves the bank and leaves the position alone. The
  // table carries the same check; rejected here so the caller gets a 400 rather
  // than a 500 surfacing out of the constraint.
  let settlesSplit = false;
  if (body.settles_split !== undefined && body.settles_split !== null) {
    if (typeof body.settles_split !== "boolean") return fail(400, "invalid_amount");
    settlesSplit = body.settles_split;
  }
  if (settlesSplit && direction !== "credit") return fail(400, "settles_split_needs_credit");

  const merchantName = typeof body.merchant === "string" && body.merchant.trim()
    ? body.merchant.trim().slice(0, 100)   // bounded: this is upserted into a unique-name table
    : null;

  // A scanned QR [0048]. The payee comes from it, not from `merchant`, and the response
  // carries the Google Pay link. When the QR fixes the amount, the logged amount must be
  // that amount: otherwise the ledger says one figure and Google Pay asks for another.
  let qrText: unknown;
  try {
    qrText = await qrTextFor(db, body);
  } catch (e) {
    console.error("payee lookup failed:", e instanceof Error ? e.message : String(e));
    return fail(500, "internal");
  }
  let qr: UpiQr | null = null;
  if (qrText !== null) {
    qr = parseUpiQr(qrText);
    if (!qr) return fail(400, "invalid_qr");
    if (direction !== "debit") return fail(400, "invalid_qr");
    if (qr.amountMinor !== null && qr.amountMinor !== amountMinor) {
      return fail(400, "amount_mismatch", { qr_amount: qr.amountMinor / 100 });
    }
  }
  const payUrl = qr ? googlePayUrl(qr) : null;
  if (qr) console.log("qr fields:", qrFieldNames(qr.raw));
  // What the Shortcut opens next: for a scanned QR (an older Shortcut), Google Pay at the
  // payee; for GPay, Google Pay's home, to scan there (tested: gpay:// opens it, 13 Dec
  // 2026); for
  // Log and Log on Splitwise, nothing, and the Shortcut shows `message` instead.
  const openUrl = payUrl ??
    (body.who === GPAY || body.who === SOMEONE_NEW ? "gpay://" : null);
  const message = `Logged ₹${paiseToRupeesText(amountMinor)} · ${categoryName}` +
    (onSplitwise ? " · on Splitwise" : "") +
    (pickedDay ? ` · ${shortDay(pickedDay)}` : "");

  try {
    // ── 3. Semantics. ───────────────────────────────────────────────────────
    const { data: category, error: catErr } = await db
      .from("categories")
      .select("id, discretionary_allowed")
      .eq("name", categoryName)
      .maybeSingle();
    if (catErr) throw catErr;

    if (!category) {
      // Include the valid list: the Shortcut menu and the database can drift apart,
      // and a bare "unknown" gives no way to tell which side is wrong.
      const { data: allowed } = await db
        .from("categories")
        .select("name")
        .eq("discretionary_allowed", true)
        .eq("kind", "expense")
        .order("name");
      return fail(400, "unknown_category", {
        valid_categories: (allowed ?? []).map((c: { name: string }) => c.name),
      });
    }
    // Rejected here rather than in the trigger, so the caller gets 400 not 500.
    if (!category.discretionary_allowed) return fail(400, "committed_category");

    const { data: account, error: acctErr } = await db
      .from("accounts")
      .select("id")
      .eq("role", ACCOUNT_ROLE)
      .eq("is_active", true)
      .maybeSingle();
    if (acctErr) throw acctErr;
    if (!account) {
      console.error("no active " + ACCOUNT_ROLE + " account");
      return fail(500, "internal");
    }

    let merchantId: string | null = null;
    if (qr) {
      merchantId = await rememberPayee(db, qr, category.id);
    } else if (merchantName) {
      const { data: m, error: mErr } = await db
        .from("merchants")
        .upsert({ name: merchantName }, { onConflict: "name" })
        .select("id")
        .single();
      if (mErr) throw mErr;
      merchantId = m.id;
    }

    // ── 4. Write. No commitment link, ever. ─────────────────────────────────
    const row: Record<string, unknown> = {
      amount_minor: amountMinor,
      my_share_minor: shareMinor,
      direction,
      account_id: account.id,
      category_id: category.id,
      merchant_id: merchantId,
      note,
      source,
      affects_balance: affectsBalance,
      settles_split: settlesSplit,
    };
    if (occurredAt) row.occurred_at = occurredAt;
    // Rides the existing partial unique index on (account_id, external_id).
    if (requestId) row.external_id = requestId;

    const { data: inserted, error: insErr } = await db
      .from("transactions")
      .insert(row)
      .select("id, amount_minor, my_share_minor, occurred_at, affects_balance")
      .single();

    if (insErr) {
      // A retry of a request that already landed. Return the row that exists rather
      // than an error: the Shortcut asked for this expense to be recorded once, and it
      // has been. Reporting a failure would invite the user to tap again.
      if (insErr.code === "23505" && requestId) {
        const { data: existing } = await db
          .from("transactions")
          .select("id, amount_minor, my_share_minor, occurred_at, affects_balance")
          .eq("account_id", account.id)
          .eq("external_id", requestId)
          .maybeSingle();
        if (existing) {
          return json(200, {
            ok: true,
            idempotent: true,
            id: existing.id,
            amount_minor: existing.amount_minor,
            my_share_minor: existing.my_share_minor,
            affects_balance: existing.affects_balance,
            category: categoryName,
            occurred_at: existing.occurred_at,
            ...(qr ? { payee: qr.name ?? qr.upiId, pay_url: payUrl } : {}),
            ...(openUrl ? { open_url: openUrl } : {}),
            message,
          });
        }
      }
      if (insErr.code === "23505") return fail(409, "duplicate");
      throw insErr;
    }

    return json(200, {
      ok: true,
      id: inserted.id,
      amount_minor: inserted.amount_minor,
      my_share_minor: inserted.my_share_minor,
      affects_balance: inserted.affects_balance,
      category: categoryName,
      occurred_at: inserted.occurred_at,
      ...(qr ? { payee: qr.name ?? qr.upiId, pay_url: payUrl } : {}),
      ...(openUrl ? { open_url: openUrl } : {}),
      message,
    });
  } catch (e) {
    // Log the detail server-side, return a generic message.
    console.error("ingest failed:", e instanceof Error ? e.message : String(e));
    return fail(500, "internal");
  }
});
