# `/ingest` contract

Supabase Edge Function, Deno. `POST /functions/v1/ingest`.

This file exists because two components must agree on it and whichever is built second
otherwise guesses at the first. Build the function against this, then the Shortcut
against this — not against the function.

## Request

```
Authorization: Bearer <INGEST_TOKEN>
Content-Type: application/json
```

```jsonc
{
  "amount":      485.50,      // REQUIRED. Rupees, not paise. Number, > 0, max 2dp.
  "category":    "Food",      // REQUIRED. Must match a categories row with
                              //   discretionary_allowed = true.
  "my_share":    200.00,      // optional. Rupees. Defaults to amount. Must be <= amount.
                              //   May be 0: money moved, none of it was your spending.
                              //   That is a settlement -- paying a friend back for a
                              //   meal already charged to your allowance when you ate
                              //   it. Charging it again would double-count.
  "note":        "dosa",      // optional. Max 200 chars.
  "merchant":    "CTR",       // optional. Upserted into merchants by name.
  "occurred_at": "2026-08-25T13:04:00+05:30",  // optional. Defaults to now().
  "date":        "2026-12-14",  // optional. A day only, IST, as the Pay Shortcut's date
                              //   picker sends it [16 Dec 2026]. Today or "" is now; an
                              //   earlier day keeps now's time of day; a later day is
                              //   refused (date_too_far_ahead). occurred_at wins if both.
  "direction":   "debit",     // optional. "debit" | "credit". Defaults to "debit".
  "affects_balance": true,    // optional. Defaults to true. False means the money did
                              //   not move your account. Two shapes: a debit someone
                              //   else paid, where the spend is still yours; and a
                              //   credit handed back in cash, where what you are owed
                              //   falls but no tracked account changed.
  "settles_split": false      // optional. Defaults to false. Credits only. True when
                              //   the money is someone squaring up what they owed you,
                              //   which reduces the Splitwise position. Leave it off
                              //   for money arriving for any other reason -- a stipend
                              //   by hand, a gift -- or the position drops for nothing.
}
```

### Who may call it

Two credentials, one endpoint.

| Caller | Bearer | `source` written |
|---|---|---|
| iPhone Shortcut | `INGEST_TOKEN` | `shortcut` |
| the PWA | signed-in user's Supabase JWT | `app` |

The shared secret is compared first, in constant time. Only on a miss does the function
ask the auth server whether the bearer is a live session, so the Shortcut's path stays a
local comparison and the browser pays for the round trip.

The PWA cannot hold `INGEST_TOKEN` — anything the bundle knows, every visitor knows.
`getUser()` verifies against the auth server rather than decoding the JWT locally, so a
revoked or expired session is rejected even though its signature still checks out.

### The three shapes of a shared expense

| | `amount` | `my_share` | `affects_balance` | `direction` |
|---|---|---|---|---|
| you paid, all yours | 500 | — | — | debit |
| you paid, part yours | 948 | 474 | — | debit |
| someone else paid | **your share** | same | `false` | debit |
| you settle up with them | 500 | `0` | — | debit |
| they settle up with you, into the bank | 474 | `0` | — | credit |
| they hand you cash | 474 | `0` | `false` | credit |
| money in for any other reason | 74250 | `0` | — | credit, `settles_split` off |

For "someone else paid", send **your share as the amount**. Their total is Splitwise's
business, not this endpoint's.

No `account` field: with one account, resolve `account_id` server-side by looking up
the account whose `role` is `spending`. That removes a menu from the Shortcut and a whole class of error.

No `external_id` field, but an optional `request_id`. The Shortcut may send a string of
up to 64 characters; the endpoint stores it as `external_id`, which rides the existing
partial unique index on `(account_id, external_id)`. Re-sending the same `request_id`
returns `200` with `idempotent: true` and the row that already exists, so a double tap
or a retried request cannot record the same expense twice. Omit it and behaviour is
unchanged.

The key has to come from the caller. Two identical coffees on the same day are two real
expenses and must stay two rows, so the endpoint cannot dedupe by comparing values --
only the caller knows whether a second request is a retry or a second coffee.

No commitment link fields, ever. The Shortcut writes `source = 'shortcut'`, and a
database trigger rejects any shortcut row carrying a link or naming a committed-only
category. The endpoint should reject those cases first with a readable message rather
than letting the trigger produce a 500.

## Rupees on the wire, paise in the database

The Shortcut cannot do reliable integer arithmetic, so conversion happens server-side:
`Math.round(amount * 100)`. Never `parseInt`, never client-side multiplication —
`4.85 * 100` is `484.99999999999994` in IEEE-754 and truncates to ₹4.84.

## Response 200

```jsonc
{ "ok": true, "id": "uuid", "amount_minor": 48550, "my_share_minor": 20000,
  "category": "Food", "occurred_at": "2026-08-25T13:04:00+05:30" }
```

Echo the stored values back. The Shortcut shows them in a notification, which is the
only confirmation that the right number landed.

## Errors

Always JSON, never an HTML error page — the Shortcut cannot parse HTML.

| Status | `error` | When |
|---|---|---|
| 401 | `unauthorized` | Missing or wrong bearer token |
| 400 | `invalid_json` | Body is not parseable JSON, or is not an object |
| 400 | `invalid_amount` | Missing, ≤ 0, non-numeric, or > 2dp |
| 400 | `unknown_category` | No matching row — include the valid discretionary list in the response |
| 400 | `committed_category` | Category exists but `discretionary_allowed = false` |
| 400 | `share_exceeds_amount` | `my_share > amount` |
| 400 | `settles_split_needs_credit` | `settles_split: true` on a debit. What a payment does to the position is decided by the share. |

| 409 | `duplicate` | Reserved. Cannot arise from this endpoint — see below. |
| 500 | `internal` | Anything else. Log the detail server-side, return a generic message. |

**Validation order matters:** token, then shape, then semantics. Never touch the
database before the token check.

**409 is now nearly unreachable.** The partial index on `(account_id, external_id)
where external_id is not null` can fire once `request_id` is supplied — but that case is
answered with `200` and `idempotent: true`, not an error, because the caller asked for
one expense and one expense exists. A `409` survives only for a collision with an
`external_id` written by statement import, which nothing the Shortcut sends can arrange.

## occurred_at bounds

`occurred_at` must be strict ISO 8601 with a time — `2026-08-28T15:30:00+05:30`, the
same instant as `Z`, or `2026-08-28T15:30:00` with no zone at all, which is read as IST.
A bare date with no time is rejected.

Reading a zone-less timestamp as IST is a correction, not leniency. `new Date()` treats
one as *local* time, the function runs on a UTC host, and a 13:04 timestamp from a phone
in Delhi was being stored as 13:04 UTC — 18:34 IST, five and a half hours out, with
nothing to show for it. Every boundary in this schema is IST.

`new Date()` accepts far more than that and fails silently rather than loudly:
`"Feb 30 2026"` parses to 2 March, and a mistyped year is accepted without comment. A
future-dated row is not harmless either — the weekly view charges it against the week it
falls in [0005], so a typo quietly consumes an allowance you have not reached.

| Bound | Reason |
|---|---|
| at most 24h ahead | absorbs phone/server clock skew, rejects `2126` |
| at most 5 years behind | a backfill is plausible; a decade is a typo |

| Error | When |
|---|---|
| `invalid_date` | not ISO 8601, or a date that does not exist |
| `date_too_far_ahead` | more than 24 hours in the future |
| `date_too_far_behind` | more than 5 years in the past |
| `invalid_request_id` | empty, or longer than 64 characters |

## Token handling

- Generate with `openssl rand -base64 32`. Store via `supabase secrets set INGEST_TOKEN`.
  Never in the repo, never in a committed `.env`.
- **Compare in constant time.** A naive `===` on a secret leaks length and prefix
  through timing. Use `crypto.subtle.timingSafeEqual` over encoded bytes, after
  checking that the lengths match.
- The function uses the **service role key** from its environment: the bearer token
  authenticates the caller, the service key authorises the write.
- The Shortcut stores the token in plain text. Accepted — it is inspectable by anyone
  holding the unlocked phone, which is the threat model of the banking app already there.
- Rotation: set a new secret, redeploy, update the Shortcut. No versioning scheme; with
  one client it is not worth the complexity.

## Shortcut

Action Button → number input (`inputmode` decimal) → category menu → optional note →
POST → notification showing the echoed amount and category.

Menu, in order, seven entries so it fits one screen without scrolling:

```
Food · Commute · Travel · Groceries · Shopping · Health · Misc
```

Committed categories are absent by design. Anything logged here is discretionary by
construction — that is the invariant the whole allowance calculation rests on.

**Offline behaviour is undecided and must be decided deliberately, not discovered.**
Shortcuts has no retry. Either wrap the POST so a failure appends the payload to an
iCloud Drive file with a second shortcut to drain the queue, or accept the loss and
re-log. Pick one before day one.

Two things to test on the phone in five minutes each, and not to design around until
they are: whether a Shortcut presenting a menu can run without unlocking, and whether
the hidden `<input type="checkbox" switch>` haptic trick still fires on iOS 26.

## Pay and log: UPI QR [0048]

A second Shortcut, on the Action Button, makes logging part of paying: it scans a UPI QR,
logs the payment here, then opens Google Pay with the payee filled in. You type the amount
there (unless the QR fixed one) and enter your UPI PIN. Tested on the phone on 13 Dec 2026 with a ₹1
payment to a friend's personal QR: Google Pay opened with name and amount filled, and
the payment went through.

Why at payment time: the bank sends no email and no reliable SMS for UPI debits, and iOS does
not let a Shortcut read another app's notifications, so there is nothing to read after
the fact. Logging is the step before the PIN instead.

### Lookup (reads only)

```jsonc
{ "lookup": true, "qr": "upi://pay?pa=shop@ybl&pn=Shop&am=120.50" }   // qr optional
```

```jsonc
{ "ok": true, "payee": "Shop", "upi_id": "shop@ybl",
  "amount": 120.5,          // rupees the QR fixes, or null: ask for one
  "category": "Groceries",  // this payee's last category, or null
  "categories": ["Groceries", "Food", "Commute", "Travel", "Shopping", "Health", "Misc"] }
```

`categories` is the discretionary menu in the usual order with the learned category moved
first, so the Shortcut shows a menu every time and the likely answer is the top row.
Without `qr` it is just the menu (`payee`, `amount`, `category` null).

### Log

The ordinary request plus `qr`, the scanned text unchanged. The payee comes from the QR
(`pa` is the key, `pn` the display name) and `merchant` is ignored. The row is written
exactly as any Shortcut row: discretionary, `source = 'shortcut'`. The payee's
`merchants.default_category_id` becomes this payment's category. The response adds:

```jsonc
{ "payee": "Shop", "pay_url": "gpay://upi/pay?pa=shop@ybl&pn=Shop&cu=INR" }
```

`pay_url` is `gpay://upi/pay?pa=<upi id>&pn=<name>&cu=INR`, built from the QR's `pa` and
`pn` and nothing else; `&am=` is added only when the QR itself fixes an amount
[15 Dec 2026]. Two earlier shapes opened Google Pay with name and amount filled in and
were then refused. The QR passed through whole with the amount appended (until 14 Dec):
a real QR carries `mode`, `sign`, `aid`, `purpose` and merchant codes that describe or
sign it as printed. Then `pa`, `pn`, `am`, `cu` alone (14 Dec): a plain personal QR for
₹130 came back "UPI limit reached", which is how Google Pay refuses a person-to-person
payment whose amount arrived in a link (the ₹1 test on 13 Dec went through). So the
amount is typed in Google Pay, as it would be after scanning there, and the ledger keeps
the amount typed in the Shortcut. If the two differ, correct the row in the app.
Each log writes the QR's field names, never their values, to the function log as
`qr fields:`, so a declined payment can be matched against what its QR carried.

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_qr` | Not `upi://pay?…`, no valid `pa`, a malformed `am`, over 1,000 characters, or on a credit |
| 400 | `amount_mismatch` | The QR fixes an amount and `amount` differs. Carries `qr_amount`. |

**The row is logged before you pay.** Google Pay does not report back. If a payment fails
or you back out, delete the row in the app.

### `who`, `open_url` and `message`

Lookup and log both take `who`, the name picked from the payee list, beside `qr`. A
non-empty `qr` wins; otherwise a known payee's name stands for its QR, and `Scan QR`,
`Without QR`, `Log` and `Log on Splitwise` stand for none. The Shortcut sends both every time, one
empty, which is what keeps it free of branches.

A successful log also returns `open_url` — the Google Pay link for a QR or known payee,
`gpay://` for `Without QR` (opens Google Pay to pick them there; tested 13 Dec 2026),
absent for `Log` and `Log on Splitwise` — and `message`, "Logged ₹450.00 · Food". Every failure carries
`message` too, "Not saved: <error>", so the Shortcut's last step is: open `open_url` if
there is one, otherwise show `message`.

### The menu (reads only)

```jsonc
{ "payees": true }
```

```jsonc
{ "ok": true,
  "names": ["GPay", "Log", "Log on Splitwise"],
  "qrs": {} }
```

Three entries, the Shortcut's first screen [16 Dec 2026]. `GPay` logs, then opens Google
Pay's home screen (`open_url` is `gpay://`), where you scan the QR inside Google Pay and
type the amount there. The Shortcut no longer scans anything: a payment whose amount
arrives in a link to a person came back "UPI limit reached", and scanning in the
Shortcut and again in Google Pay is two scans. `Log` is for a payment made inside another
app (Zomato, Swiggy, Blinkit): it logs and opens nothing (it was `Just log` until 14 Dec
2026, and that name is still accepted). `Log on Splitwise` is for a bill someone else paid:
it logs the amount as your share with `affects_balance` false, so the bank does not move
and what you're owed falls by it, and opens nothing. Its `message` ends "· on Splitwise".
Both Log entries take a `date`; one before today adds the day to `message`
("Logged ₹450.00 · Food · 14 Dec").

The menu was `Scan QR`, `Without QR`, `Log`, `Log on Splitwise` until 16 Dec 2026, and up
to 12 recently scanned payees sat between the first two until 14 Dec. All of those names
are still accepted from an older Shortcut: `Without QR` does what `GPay` does, a scanned
`qr` still gets its payee link, and `qrs` stays in the reply, empty.

### Building the Shortcut

The iPhone has one Action Button, so one Shortcut, **Pay**, covers every payment. The
Shortcut is kept short on purpose: everything that can be decided on the server is
(13 Dec 2026), because a Shortcut cannot be installed from Windows and
every box is built by hand.

Copy the URL and `Authorization` header by duplicating the old logging Shortcut's Get
Contents of URL twice.

1. **Get Contents of URL** — POST, JSON `payees` (Boolean, true).
2. **Get Dictionary Value** `names` in Contents of URL → **Choose from List** →
   **Set Variable** `Who`.
3. **If** `Who` is not `GPay`: **Ask for Input** (Date, Default Answer: Current Date) →
   **Format Date** (Custom, `yyyy-MM-dd`) → **Set Variable** `Day`. **End If**.
4. **Get Contents of URL** — POST, JSON `lookup` (Boolean, true), `who` (Text, `Who`).
   **Set Variable** `Lookup`.
5. **Ask for Number** (decimals on) → **Set Variable** `Amount`.
6. **Get Dictionary Value** `categories` in `Lookup` → **Choose from List** →
   **Set Variable** `Category`.
7. **Get Contents of URL** — POST, JSON `amount` (Number, `Amount`), `category` (Text,
   `Category`), `who` (Text, `Who`), `date` (Text, `Day`). **Set Variable** `Result`.
8. **Get Dictionary Value** `open_url` in `Result`. **If** it has any value: **Open URLs**.
   **Otherwise**: **Get Dictionary Value** `message` in `Result`, **Show Notification**.
   **End If**.
