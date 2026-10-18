// What the app does when a session goes bad.
//
//   node scripts/session-test.mjs http://localhost:5173
//
// Tokens expiring is not the risk -- they always will. The risk is what you are
// looking at when it happens: a sign-in screen is correct, a spinner that never
// resolves or an authenticated shell full of empty data is not.
//
// No real credentials are involved. A session is planted in localStorage where
// supabase-js looks for it, and the auth endpoint is intercepted to fail the way it
// would in each scenario.

import { chromium } from "playwright";

const base = process.argv[2] ?? "http://localhost:5173";
const REF = process.env.SUPABASE_PROJECT_REF ?? "example";
const KEY = `sb-${REF}-auth-token`;

const b64url = (o) =>
  Buffer.from(JSON.stringify(o)).toString("base64")
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

// Structurally valid, cryptographically meaningless. supabase-js decodes the payload
// to read exp; the server would reject it, which is the point of every case below.
function jwt(expEpoch) {
  return [
    b64url({ alg: "HS256", typ: "JWT" }),
    b64url({ sub: "00000000-0000-0000-0000-000000000000", role: "authenticated",
             aud: "authenticated", exp: expEpoch, iat: expEpoch - 3600,
             email: "test@example.invalid" }),
    "not-a-real-signature",
  ].join(".");
}

function session(expEpoch) {
  return {
    access_token: jwt(expEpoch),
    token_type: "bearer",
    expires_in: 3600,
    expires_at: expEpoch,
    refresh_token: "planted-refresh-token",
    user: { id: "00000000-0000-0000-0000-000000000000", aud: "authenticated",
            role: "authenticated", email: "test@example.invalid",
            app_metadata: {}, user_metadata: {}, created_at: new Date(0).toISOString() },
  };
}

const past = Math.floor(Date.now() / 1000) - 7200;   // expired two hours ago
const future = Math.floor(Date.now() / 1000) + 3600; // still valid on paper

// What the user is looking at. "signin" is the correct destination for every failure.
async function classify(page) {
  return await page.evaluate(() => {
    const t = document.body.innerText;
    const hasPw = !!document.querySelector('input[type="password"]');
    if (hasPw) return "signin";
    if (/Could not load/i.test(t)) return "error-with-retry";
    // Two loading states, and they look nothing alike. App.tsx renders the literal
    // "Loading..." while the session is still resolving; Home's data load is a
    // skeleton carrying no text at all. Matching only the text broke out of the wait
    // loop on the first poll of the second one and reported whatever was on screen
    // mid-load, which read as an app failure when the harness was simply blind.
    if (/^\s*Loading/m.test(t)) return "stuck-loading";
    if (document.querySelector('[aria-busy="true"]')) return "stuck-loading";
    if (/no primary goal/i.test(t)) return "empty-shell";
    if (/left this week|Net worth|Total spent/i.test(t)) return "authenticated-content";
    return "unknown: " + t.slice(0, 60).replace(/\s+/g, " ");
  });
}

const CASES = [
  {
    name: "expired token, refresh rejected",
    plant: past,
    route: async (page) => {
      await page.route("**/auth/v1/token**", (r) =>
        r.fulfill({ status: 400, contentType: "application/json",
                    body: JSON.stringify({ error: "invalid_grant",
                                           error_description: "Refresh Token Not Found" }) }));
    },
    expect: "signin",
    why: "the refresh token is gone server-side -- revoked, or the project was reset",
  },
  {
    name: "expired token, auth server 500",
    plant: past,
    route: async (page) => {
      await page.route("**/auth/v1/token**", (r) =>
        r.fulfill({ status: 500, contentType: "application/json",
                    body: JSON.stringify({ message: "internal" }) }));
    },
    expect: "signin",
    why: "Supabase auth is down while your token happens to be expired",
  },
  {
    name: "expired token, network unreachable",
    plant: past,
    route: async (page) => { await page.route("**/auth/v1/**", (r) => r.abort()); },
    expect: "signin",
    why: "opened offline after the token lapsed",
  },
  {
    name: "unexpired token, but the server rejects it",
    plant: future,
    route: async (page) => {
      await page.route("**/rest/v1/**", (r) =>
        r.fulfill({ status: 401, contentType: "application/json",
                    body: JSON.stringify({ message: "JWT expired" }) }));
    },
    expect: "error-with-retry",
    why: "clock skew, or a JWT secret rotation -- the client believes it is valid",
  },
  {
    name: "garbage in localStorage",
    plantRaw: "{ not json",
    expect: "signin",
    why: "storage corrupted or written by an older version",
  },
];

const browser = await chromium.launch();
let fails = 0;

for (const c of CASES) {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(String(e).split("\n")[0]));

  await page.goto(base, { waitUntil: "domcontentloaded" });
  await page.evaluate(
    ([k, v]) => localStorage.setItem(k, v),
    [KEY, c.plantRaw ?? JSON.stringify(session(c.plant))],
  );
  if (c.route) await c.route(page);

  // Wait for the app to land somewhere rather than sampling at a fixed moment, and
  // report how long it took: a screen that resolves correctly after twelve seconds is
  // still a bad screen, so the duration is part of the result.
  const t0 = Date.now();
  await page.goto(base, { waitUntil: "domcontentloaded" });
  let got = "stuck-loading";
  for (let i = 0; i < 60; i++) {
    got = await classify(page);
    if (got !== "stuck-loading") break;
    await page.waitForTimeout(250);
  }
  const took = Date.now() - t0;
  const ok = got === c.expect;
  const slow = took > 6000;
  if (!ok || slow) fails++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${c.name}`);
  console.log(`        ${c.why}`);
  console.log(`        expected ${c.expect}, got ${got} after ${(took/1000).toFixed(1)}s${slow ? " -- TOO SLOW" : ""}`);
  if (errors.length) {
    fails += 0;
    console.log(`        uncaught: ${[...new Set(errors)].join(" | ")}`);
  }
  await ctx.close();
}

await browser.close();
console.log(`\n${fails} failure(s) across ${CASES.length} scenarios`);
