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
the `ACCOUNT_NAME` setting (default `Demo bank`). That removes a menu from the Shortcut and a whole class of error.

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
