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

const ACCOUNT_NAME = Deno.env.get("ACCOUNT_NAME") ?? "Demo bank";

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
const fail = (status: number, error: string, extra?: Record<string, unknown>) =>
  json(status, { ok: false, error, ...(extra ?? {}) });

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
  return paise;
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

  // False means the money did not move the selected bank account. Legal on both directions
  // [0014]: a debit someone else paid, where the spend is still yours; and a credit
  // handed back to you in cash, where what you are owed falls but no tracked account
  // changed. 0012 rejected the second and was wrong to -- the money arrives, it just
  // does not arrive here.
  let affectsBalance = true;
  if (body.affects_balance !== undefined && body.affects_balance !== null) {
    if (typeof body.affects_balance !== "boolean") return fail(400, "invalid_amount");
    affectsBalance = body.affects_balance;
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
    ? body.merchant.trim()
    : null;

  // The bearer token authenticated the caller; the service key authorises the write.
  const db = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
    { auth: { persistSession: false } },
  );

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
      .eq("name", ACCOUNT_NAME)
      .maybeSingle();
    if (acctErr) throw acctErr;
    if (!account) {
      console.error("account " + ACCOUNT_NAME + " not found");
      return fail(500, "internal");
    }

    let merchantId: string | null = null;
    if (merchantName) {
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
    });
  } catch (e) {
    // Log the detail server-side, return a generic message.
    console.error("ingest failed:", e instanceof Error ? e.message : String(e));
    return fail(500, "internal");
  }
});
