# Personal expense tracker — working context

Single user, single account, INR, zero recurring cost. iPhone 17 + Windows, no Mac.
The full product reasoning lives in `docs/PRD.md`. This file carries only what a coding
session needs in front of it.

## The one-paragraph version

Discretionary spend is logged from an iPhone Shortcut into a Supabase Edge Function.
Committed spend (rent, the prepaid dinner plan, subscriptions, recharges, the flight)
posts itself on its due date and never passes through the Shortcut. A weekly baseline
of ₹4,428.71 plus cumulative drift produces a weekly allowance; the goal screen shows
what is left this week. Everything else is downstream of that. The baseline is frozen
between logged `goal_changes` rows, not for the life of the goal — see "Goal changes
applied" below.

## Non-negotiable invariants

1. **Money is `bigint` paise.** Never float, never rounded at display time. Rupees on
   the wire, paise in the database, `Math.round(amount * 100)` server-side only —
   `4.85 * 100` is `484.99999999999994` in IEEE-754.
2. **Commitment is determined by the link columns, never by category.** `Travel` holds
   both the ₹10,000 flight (committed, carries `planned_transaction_id`) and a weekend
   trip (discretionary, carries neither). Any code that infers commitment from
   `category_id` is wrong even when it happens to give the right answer today.
3. **Anything arriving via the Shortcut is discretionary by construction.** Enforced by
   a trigger, not by convention.
4. **Committed spend never reduces the weekly allowance.** Its money was subtracted
   before the baseline was computed; letting it also consume allowance charges for it
   twice. Committed outflows before 19 Dec are ₹90,775 against ₹74,023 of discretionary
   — a leak drives the allowance permanently negative in week one.
5. **`occurred_at` is separate from `posted_at`;** `amount_minor` is what left the
   account, `my_share_minor` is what was actually spent. Balance reads the first,
   drift reads the second.
6. **Transfers are two legs sharing a `transfer_group_id`.** Dormant at P0 (one
   account) but every spend aggregate must still filter `not is_transfer`.
7. **Every week boundary is IST.** Supabase runs UTC. Without the cast, anything
   between 00:00 and 05:30 IST buckets into the wrong week or month — and late-night
   spend is exactly what these views exist to measure.
8. **Unspent allowance rolls forward.** A quiet week produces negative drift and raises
   every later allowance. Never clamp, never reset weekly.
9. **The goal does not move when spending deviates.** Deviation moves future allowance.

## Corrections applied to the PRD's original DDL

Each is marked `[FIX-n]` in `supabase/migrations/0001_initial_schema.sql` and asserted
in `supabase/tests/regression.sql`. All were reproduced against Postgres 16 before
being fixed. Do not revert one without reading its reason.

| Fix | What was wrong |
|---|---|
| 1 | `opening_balance_as_of` was `date` while §7 assigns it `now()`. A date truncates to 00:00 UTC = 05:30 IST, so reconciling at 20:00 IST re-subtracted everything logged earlier that day. Now `timestamptz`. |
| 2 | Nothing stopped a committed item being logged by hand without its link. Rent logged that way lands in drift at ₹16,000 — 4.2 weeks of allowance, gone silently. Now a `discretionary_allowed` flag plus a trigger. |
| 3 | Three named events require `baseline_weekly_minor` to move (stipend not arriving, receivable slipping, a committed item overshooting) and `goal_changes` had no column to move it. Added old/new baseline columns. |
| 4 | **Every view bypassed RLS.** Views run as their owner unless `security_invoker = true`. Verified: the `anon` role read balance, drift and net worth while the base tables returned zero rows. The anon key ships in the JS bundle by design, so this was public. |
| 5 | `v_spend` and `v_discretionary_monthly` had no IST cast — the fix landed in the weekly view only. ₹1,000 spent at 02:00 IST on 1 September appeared in August. |
| 6 | `v_account_balance` had no upper bound on `occurred_at`, so future-dated rows reduced today's balance. |
| 7 | `v_discretionary_monthly` classified commitment by `category_id + account_id`, violating invariant 2 in the same document that states it. |
| 8 | `v_discretionary_weekly` had no horizon filter. Baseline is prorated at the boundary weeks, spend was not — money spent the day before the goal started was charged against a 6-day baseline while already sitting inside `start_balance_minor`. |
| 9 | `refund_of` did not check whether its parent was committed. A cancelled flight injected ₹10,000 of phantom underspend — 2.6 weeks of extra allowance. |
| 10 | `v_goal_drift` summed unelapsed weeks. An empty ledger reported **−₹64,022.72** of cumulative drift, which through the allowance identity yields ₹8,484/week against a ₹3,830 baseline. |
| 11 | The allowance identity lived in prose. It is now `v_goal_state`, one row, computed once. `remaining_days` is derived from dates, which retires the PRD's unreconciled 116-vs-117-day split. |

Also: `transactions.updated_at` never updated (no trigger); the backup covered nine
tables and omitted `assets`, `merchants` and `budgets`, so a restore left
`asset_snapshots` orphaned and `v_net_worth` unreconstructable.

## The allowance identity

Lives in `v_goal_state`. Do not reimplement it in the client.

```
allowance_this_week = (baseline_weekly − drift × 7 / remaining_days) × days_in_week / 7
remaining_this_week = allowance_this_week − spent_this_week
safe_per_day        = remaining_this_week / days_left_in_week
```

`drift` is cumulative over **elapsed weeks only**. `remaining_days` counts from the
current week's effective start to `target_date` inclusive, so the allowance is stable
across a week and moves each Monday. Partial weeks at both horizon boundaries are
prorated by `days_in_week`.

Reconciling never changes the allowance — balance is not an input to it. If an
implementation makes reconciliation move the allowance, it has a double-counting bug.

Inside the final 7 days (`is_final_week`) show an absolute rupee figure, not a weekly
rate: as `remaining_days → 0` the identity explodes and prints something arithmetically
correct and useless.

## One definition of discretionary spend

`v_discretionary_txn` (migration 0008) is the only place the rule lives. Everything that
aggregates discretionary spend selects from it: `v_discretionary_weekly`,
`v_goal_projection`, and `src/totals.ts` on the client.

The rule was previously written out longhand in four places, and an adversarial pass
found all four disagreeing on the same rows:

| Where | What it got wrong |
|---|---|
| `v_discretionary_monthly` | A refund of the cancelled flight injected −₹10,000 of phantom underspend. [FIX-9] had been applied to the weekly view alone — the same shape of miss as [FIX-5]. |
| `v_goal_projection` | Same −₹10,000, plus a Splitwise settlement credit took off another ₹800. It had no refund-parent check at all. |
| `src/totals.ts` (was inline in `ExpensesTab`) | Summed debits only, so a refund reduced the weekly chart but not the "Total spent" donut directly above it. It also could not have done better: `refund_of` was not in the `Txn` type or the fetch. |
| `src/totals.ts` (was inline in `ExpensesTab`) | `!isDiscretionary(t)` is true for a transfer leg, so transfers counted as committed spend — the filter invariant 6 exists to require. |

A credit reduces spend only when it carries `refund_of` **and** that parent is itself
discretionary. A settlement credit carries no `refund_of`, which is what keeps the
Splitwise position out of drift — see the Splitwise decision below.

`v_txn_feed` (migration 0009) hands that answer to the client as `counts_spend`, and
`v_discretionary_txn` is built on it, so the rule exists exactly once in the whole
system. The client used to re-derive it by looking up the refund's parent inside the
2,000-row fetch window; a parent older than that window was invisible, so the browser
guessed. The database can always see the parent. `src/totals.ts` now only adds up rows
that arrive already marked, which is also what makes the page-wise sum equal the
whole-set total — a refund whose parent sits on another page still nets.

`v_discretionary_monthly` keeps its own `FROM`: it is not goal-scoped, and rebasing it
on the horizon-clipped view would silently narrow what it reports. It gained only the
refund-parent check.

The invariant that holds all this together is asserted in `supabase/tests/regression.sql`:

```
v_goal_projection.discretionary_spent_minor = sum(v_discretionary_weekly.spend_minor)
```

## The landing projection

**Computed, never displayed.** The figure led the Plan screen and closed the Today
screen, and came off both in `f109aaf`. The target is measured *after* the bills that
fall just past the goal date — the 20 Dec rent and the Dec/Jan recharges, ₹18,477 in
all — so the balance on 19 Dec always reads about eighteen thousand above ₹1,40,000,
and every rupee of that gap is already owed. However it was captioned, it read as
slack. The build-up, the total and the floor sheet are all gone; `Ledger` in
`Bits.tsx` is the orphaned renderer, kept for a future goal screen. `v_goal_projection`
still computes it and `PlanTab` still reads that view for the pool and baseline
figures. Do not put the figure back.

`v_goal_projection` (migration 0007) answers the question the allowance identity cannot:
does this land on the target. It needs money that has not moved — commitments still to
post, stipends still to arrive — which lives in `planned_transactions` and
`recurring_rules`, tables the client never reads.

```
landing = cash + splitwise + income_remaining − committed_remaining − discretionary_remaining
```

The one non-obvious term is the last. Summing every future weekly allowance collapses:

```
Σ (baseline − drift × 7 / remaining_days) × days_in_week / 7
  = baseline × remaining_days / 7 − drift
```

so the whole remaining discretionary budget is one subtraction that already carries the
drift correction — no week-by-week simulation. Then `spent_this_week` comes off it,
because `remaining_days` is anchored to the current week's effective start rather than to
today: without that subtraction the projection re-budgets days already lived and paid for
out of cash, and reports a landing low by exactly this week's spend.

`pool_left_minor` reaches the same figure from the other direction — whole-horizon pool
less everything spent, never mentioning drift. The two agree while all spend sits in
elapsed or current weeks, to within about 8 paise, since each elapsed week rounds its own
prorated baseline. Spend logged into a **future** week separates them on purpose:
`pool_left` subtracts it, while the identity still hands out that week's full allowance
because drift counts elapsed weeks only [FIX-10]. Neither is wrong — they answer
different questions.

0007 capped discretionary spend at today, reasoning by analogy with [FIX-6]. 0008 removed
that: 0005 had already rejected the analogy for the weekly view and given the reason —
`v_account_balance` answers "how much is in the account now", where a row dated tomorrow
has not left; the allowance answers "how much of this week's budget is consumed", where
an expense dated Friday is charged on Wednesday because that is the conservative
direction. The projection is a budget figure, so it follows the allowance, not the
balance.

Splitwise is inside the landing figure because the goal's own derivation put it there:
PRD §6A counts the ₹3,232.00 receivable inside `available`. The current position minus
that ₹3,232.00 is why the projected surplus sits ₹85 above the PRD's ₹18,477 reserve.

Committed spend is filtered to `expected_on <= target_date`: rows after the horizon (the
January recharges, the 20 Dec rent) were never in the baseline.

`avg_daily_spend_minor` is the one figure that excludes today (migration 0010). It
divides `spent_before_today_minor` by `completed_days` — start_date through *yesterday*.
Dividing spend-to-date by `elapsed_days`, which counts today, was wrong at both ends: on
day 4 it charged three finished days of spending against four days, and because today
fills in as it goes, the rate climbed all day and reset at midnight — lowest exactly when
you check it in the morning. Measured on the live ledger it reported ₹361.98 against a
true ₹482.63. `completed_days` is null-safe on day one, so the tile shows a dash rather
than inventing a rate from a few hours.

`elapsed_days` still counts today, because it is a position rather than a rate: "day 4 of
117" is correct on the fourth day. Today also still counts toward `spent_this_week_minor`
and the pool — only the average excludes it.

## Recurring rules end

`recurring_rules.until` (migration 0011) is the last date a rule may post, inclusive.
Null means indefinite. `post_due_commitments()` and `v_goal_projection` both respect it.

Before it existed every rule ran forever, and two were already contradicted by the
documents: PRD 6A says the last dinner block was bought 20 Nov and covers to 20 Dec, so
there is no December purchase, and the lease ends in December, so no January rent
applies. Left alone the poster would have written 63,000 of charges that never happen by
31 March, silently, at 09:00 IST.

Everything stops at the goal date except rent, which outlives it by one day — the 20 Dec
charge is real and is part of the 18,477 reserved so 1,40,000 means 1,40,000 clear.

| Rule | `until` | Charges | Last |
|---|---|---|---|
| Rent | 2026-12-20 | 4 | 20 Dec |
| Dinner plan | 2026-12-19 | 3 | 20 Nov |
| Claude / Jio / Netflix / YouTube / Spotify | 2026-12-19 | 4 each | 7–18 Dec |
| Stipend (credit, never auto-posts) | 2026-12-19 | 4 | 30 Nov |

Those counts are PRD §6A's own reconciliation — rent 4×, food 3×, each subscription 4×,
Jio 4×, stipend 4×. Running the poster to 30 June 2027 now writes exactly 43 payments
totalling ₹1,09,053, which is §6A's 44 and ₹1,09,252 less the ₹199 Mobile #3 already
posted on 26 Aug. Asserted in `regression.sql`.

## After the goal ends

Undecided, and deliberately so — to be settled in late December. The shape agreed so
far: the expense system keeps running on committed and discretionary spend, the
committed set changes (rent and the dinner plan drop out), and the goal screen shows a
placeholder rather than a stale target. Nothing has been built for this yet.

## Goal changes applied

Every post-launch revision goes through `goal_changes`, which is the only thing allowed
to rewrite `baseline_weekly_minor`. The table is the audit trail; the app does not yet
surface it, so read it here.

| When | Change | Baseline | Why |
|---|---|---|---|
| 28 Aug 2026 | target ₹1,50,000 → ₹1,40,000 | ₹3,830.42 → ₹4,428.71 | The ₹10,000 released was returned to discretionary spend rather than banked. |

Target and baseline are the two ends of one derivation — `pool = available − committed
− target`, `baseline = pool / horizon × 7` — so they move together or not at all.
Editing `target_minor` alone is inert, not merely wrong: nothing at runtime derives the
baseline from the target, so the screen would show a target the allowance is not
working toward. `scripts/change-goal-target.sql` does both in one transaction and logs
the row. Note the seed's derivation is now `2,14,022.66 − 1,40,000 = 74,022.66 over 117
days`, and the ₹1,68,477 landing projection in PRD §6A leaves ₹1,40,000 clear, not
₹1,50,000.

`scripts/change-goal-windfall.sql` moves the other knob: unplanned money in — a gift, a
bonus, a refund with nothing to net against, anything that is not the stipend and not a
Splitwise settlement. Left alone that money just inflates the balance past the target,
because "money in for any other reason" already rises the bank and touches nothing else
[see "Money coming in"]. It is not a spending deviation, so drift is the wrong channel —
folding it in there nets straight back out, since cash and `discretionary_remaining` in
the landing projection would rise by the same amount. It is a change to the pool's
resource side, the same shape as a stipend not arriving or a receivable slipping, both
already-named `goal_changes` events, so it goes through the same derivation those do:
target stays fixed, only baseline moves, spread over `v_goal_state`'s `remaining_days`
the same way `change-goal-target.sql` and `change-committed.sql` do, so all three
compose. Deliberately manual, not wired to `/ingest` or the app — a ₹50 cashback should
not move the baseline, a ₹5,000 gift should, and only a person can tell those apart.

## Dates in the regression suite

`supabase/tests/regression.sql` is 73 assertions, all passing. It was 55 passing and 17
failing until the time model was rebuilt, and every one of those failures had been
there for some time — the suite had not been run against a database on a date the
fixture did not assume.

The rule, now stated at the top of the file: **anything asserted against the balance is
dated relative to `now()`; anything asserted against spend or the horizon keeps a fixed
date.** Two schema rules pull opposite ways and every date has to satisfy both.
[FIX-6] drops rows after `now()` from `v_account_balance`, so a fixed future date is
invisible to it. [0005] charges a future-dated row against the week it falls in, so the
same row is visible to spend — which is what makes the week and month bucketing
assertions worth writing with fixed dates.

The fixture had pinned `opening_balance_as_of` to `2026-09-18` and then written rows at
`now() - 30 minutes`. While the calendar sits before September those rows fall *behind*
the anchor, so the balance could not be moved at all: twelve assertions across [0012],
[0014] and [0015] were measuring a frozen ₹20,000, and the [FIX-1] assertion that set
that anchor was itself vacuous — it proved nothing and printed PASS.

`ist(days, clock)` now builds a timestamptz from an IST wall-clock time on a day offset
from today. [FIX-1] anchors at 20:00 IST *yesterday* — yesterday so `now()` is past it
at any hour, 20:00 because the truncation being caught is a wall-clock one, and a row
at 13:00 IST that same day proves it: under a `date` column the anchor would collapse
to 05:30 IST and that row would be wrongly counted.

Two further staleness bugs, neither about time:

- [0013] asserted absolutes against a 15 September anchor while the fixture above it had
  already written shared rows dated after that anchor. It claimed a fresh anchor gave it
  clean numbers; it never did. Now deltas from a baseline captured on the spot.
- [0012] asserted that a credit which does not land is refused, and [0014] deleted that
  constraint — a friend hands you cash and it arrives, just not into `SBI Expense`. The
  assertion is inverted rather than removed, because the constraint's *absence* is now
  load-bearing. A [0014] settlement row also predated 0015 and carried no
  `settles_split`, so the position did not move and two assertions read ₹350 high.

The [0018] block is not a template for the rest: it measures deltas because it runs
last, after every other block has written to the ledger.

## The screens## The screens

Three tabs — **Today · Insights · Plan** — plus sheets. It was four; Spending was
a whole tab for a list nobody opens to browse, and its rows are evidence for the
position rather than a destination, so they moved to the foot of Plan and freed
the slot. The visual
system is in `src/styles.css`, written as one cascade; it replaced a file whose
last two sections re-declared earlier rules, so reading it no longer told you
what rendered. Do not add a "revisions" block to it. Change the rule.

| File | Answers |
|---|---|
| `TodayTab` | What can I spend right now, and am I doing all right? Dial + verdict sentence + week strip, then **Add Expense** and **Credits** — money spent, and money arriving. |
| `SpendingTab` | The ledger. Search, range and category filters, sticky date headers, tap a row for detail. Not a tab — rendered by `PlanTab`. |
| `InsightsTab` | The path, then a **Week by Week / Month by Month** segmented control, then movers and yours vs committed. |
| `PlanTab` | Where do I stand? Net position, Splitwise and bank-reconciliation sheets, the baselines, then every transaction. **No landing figure** — see below. |
| `Sheet` | Bottom sheet: portal onto `<body>`, focus trap, Escape, drag-to-dismiss, body scroll lock. |
| `TxnSheet` | One transaction, and *why* it counts or does not. |
| `Chart` | `PathChart`, `WeekBars`, `WeekStrip`, `PaceBars`. All tap-to-select. |

Four rules the redesign is built on. Breaking any of them undoes the point of it.

1. **Charts are tap-to-select, never hover.** The versions these replaced bound
   `onMouseEnter` only, so on the one device this app is built for the detail
   layer did not exist. Every chart is `role="img"` with a summary label, and
   every figure it shows is also reachable as text — which is also why chart
   bands carry no `role="button"`: at 17 weeks a band is 18px wide and would
   fail the 44px floor `scripts/a11y.mjs` asserts.
2. **Only discretionary categories get a hue.** Committed spend is neutral
   everywhere — `catColor(name, isDiscretionary)`. That is invariant 4 encoded
   in colour, and the second argument comes from the link columns, never from
   the category name [invariant 2].
3. **Over budget is amber, never red.** Invariant 8 says an overspent week is
   absorbed by the weeks after it, so the interface must not alarm about
   something the maths self-corrects. `--error` (the club garnet) is for a
   failed save or a value that will not parse, and for nothing else.
4. **One primary action per screen, and it is not floating.** The `.fab` hovered
   over all four tabs, offered "add an expense" on two screens where that is not
   the next thing anyone wants, and covered the last row of the ledger. Today
   carries **Add Expense** and **Credits** as full-width buttons instead.
   `.btn.second` is the neutral secondary; `.btn.quiet` is garnet and means
   destructive, so it can never carry an ordinary second action [rule 3].
5. **Two text greys.** Any grey light enough to read as a third tier fails
   4.5:1 on white, so `--ink-2` carries every piece of secondary text —
   captions, times, axis labels, legends — and `--mark` is barred from carrying
   words.

Explanation lives in sheets and disclosures, not permanently in the layout. Nine
grey paragraphs used to sit in three screens; they are now one tap away, shown
for the row or figure you asked about.

**A form says what it will change, as figures rather than a sentence.** `Effects`
in `Bits.tsx` renders the same three rows in the same order everywhere a row is
written — bank balance, this week's allowance, what you're owed — and writes
"No change" out rather than leaving the row off, because a missing row reads as
an oversight when not moving is the fact. It replaced a sentence per option, and
those sentences had drifted the way prose does: each named the two figures its
own case made interesting and stayed quiet about the third, so the allowance —
which no settlement ever moves — was the one least often said out loud. The
values carry no hue; a falling balance is not a warning and a rising one is not
praise [rule 3].

`v_discretionary_monthly` is finally read, by `fetchMonthly`. It is not
goal-scoped and not horizon-clipped, which is exactly why it can answer a
calendar-month question the goal-scoped views cannot. The like-for-like
comparison beside it cannot come from that view — it needs last month clipped to
the same day — so it is computed from the ledger with `counts_spend` and
suppressed in the two cases where it would lie: a previous month not fully
inside the goal, and a truncated fetch.

The dev harness derives every figure from its own ledger rather than typing them
in alongside it: `src/preview.tsx` transcribes `v_goal_drift`, `v_goal_state`
and `v_goal_projection` so a fixture cannot contradict its own transactions.
Routes are `?tab=today|insights|plan&data=sparse|full|late&state=final|over|empty|swgap|bankgap|unchecked&grain=week|month&sheet=add|settle`.
The reconciliation fixture derives both sides at their own dates from the same ledger,
so its delta and its `moved_since` cannot contradict each other.

## What the screens do not carry

Each of these was removed because something else already answered it, not for space.

| Gone | Answered by |
|---|---|
| Today's "Where it's going" | the category filter in the feed, which can also show the rows |
| Today's "Latest" | the feed itself, one tab away |
| Insights' "Your pace" | the path's own slope against the baseline |
| Insights' "Where it goes" | same as Today's |
| Plan's "Progress" | the path, over seventeen points rather than two bars |
| `TxnSheet`'s "Logged by" | nothing needed it; the source never changes a figure |
| `TxnSheet`'s discretionary explanation | the "Counts toward" row above it, which names the week |

`explain()` in `TxnSheet` now returns null for an ordinary discretionary row and the
paragraph is not rendered at all. It still speaks for every row whose behaviour is not
obvious from the four rows above it — committed, someone else paid, settling up, a
refund, a credit that is not one, and anything outside the horizon.

**Splitwise is named in exactly one place: the position on Plan.** That is the only
figure copied out of the app, so it is the only one that should carry its name. It used
to appear as a settlement route beside "Bank" and "Cash", which made the choice read as
a question about the other person's phone rather than about where the money went — and
that route has since gone entirely, because the answer was never a movement of money.

`SettleSheet` is titled **Credits**, matching the button that opens it, and holds two
options. **Settle** is money clearing a debt; **Money in** is a stipend paid by hand, a
gift, a reimbursement for something never split. Both are credits, which is why the
first was briefly called "Credited" and why that was wrong — it named the column they
share instead of the one thing that separates them, which is whether the Splitwise
position moves.

**There is no "I paid".** Paying a friend back writes `debit, my_share 0,
affects_balance true`, which is exactly what Add Expense writes for a split with a share
of zero — the same columns, to the last one. It was a second door to one row and the
worse of the two, because it forced the category to `Misc` where Add Expense lets the
meal be filed under what it was and found again in the category filter. Removing it also
made the sheet one thing rather than two: every option now points the same way, which is
what the button has always been called.

A share of zero on Add Expense is therefore a first-class case, and `Effects` says so —
"allowance: no change, owed: rises by the full amount" rather than "falls by your share"
of nothing.

"Credited" then asks how, because a Splitwise barter moves no money at all — see
"Being paid back" for how that differs from confirming the reading on Plan.

## One gesture per axis

`Sheet` drags to dismiss on the vertical axis only, and decides which axis a gesture is
on once — at the first move that travels 8px — then holds that decision until the touch
ends. Before that it read `dy` alone, so swiping across the category carousel in the Add
sheet dragged the sheet down by whatever vertical wobble the thumb added, and dismissed
it outright past 110px. Losing a half-typed expense to a sideways swipe.

Three things had to agree, and any one alone is insufficient:

- `.chiprow` sets `touch-action: pan-x`, which stops the browser's own scroller
  competing for the gesture.
- `Sheet` locks the axis, because `touch-action` cannot stop a React handler from
  reading the same touches.
- `AddSheet`'s category row stops propagation, because a misfire there loses typed
  input rather than merely looking wrong.

Deciding the axis per-move rather than once lets a diagonal swipe flip between scrolling
the row and dragging the sheet, which is worse than either.

## Shared spend

Three shapes exist. Before migration 0012 the schema could only say two of them, and
the third leaked silently.

| | `amount_minor` | `my_share_minor` | `affects_balance` | charged to allowance |
|---|---|---|---|---|
| you paid, all yours | 500 | 500 | true | 500 |
| you paid, part yours | 948 | 474 | true | 474 |
| someone else paid | **your share** | same | **false** | your share |
| you settle up | 500 | **0** | true | nothing |
| they settle up | 474 | 0 | true (credit) | nothing |

`amount_minor` on a someone-else-paid row is **your share, not their bill**. Their total
is Splitwise's business. `affects_balance` says the money never came out of this
account, and `v_account_balance` is the only view that reads it — every spend aggregate
already goes through `my_share_minor` and picks the row up for free.

Settling up needs no column of its own. Paying a friend back moves the bank and must
**not** charge the allowance a second time, because the meal was charged on the day it
was eaten; `my_share_minor = 0` says exactly that, and `check (my_share_minor >= 0)` has
always allowed it. Being paid back is a credit with no `refund_of`, which `v_txn_feed`
already excludes from spend [FIX-9].

Why this was needed at all: the original design leaned on the two errors cancelling —
logging the full 948 overstates, never logging the friend-paid dinner understates, and
"group spending deliberately alternates, so P oscillates instead of trending". That
holds for the lifetime total. It does not hold for one week, and the week is the horizon
the allowance runs on. Measured on the live ledger the day 0012 was written: a ₹948 Misc
bill charged ₹474 too much, and the position fell ₹419.24 in a day with **zero**
transactions logged.

`check (amount_minor > 0)` and `check (my_share_minor <= amount_minor)` both stood in
the way of the obvious encoding (amount 0, share 500). Relaxing them would admit ₹0.00
rows into the feed and drop a real guard, so the column went in instead.

## The Splitwise position is checked, not trusted

`v_splitwise_position` (migration 0013) is the confirmed reading plus the movement
every shared row logged since implies. Same idiom as the bank balance: an anchor
someone measured, plus everything after it.

| row | movement |
|---|---|
| you paid, share less than amount | `+(amount − share)` |
| their card (`affects_balance` false) | `−amount` |
| you settle up (`my_share` 0) | `+amount` |
| they settle up (credit) | `−amount` |
| ordinary expense | 0 |

Committed rows are excluded by the link columns. Rent has never been split.

**`v_net_worth` deliberately does NOT use it.** Net worth stays on the reading you
confirmed, because that is the only figure anyone measured; this one is inferred from
what Droplet happens to know about, and Splitwise moves for reasons it never sees — a
friend adding an expense you are in, two other people settling, a bill entered there
and never logged here. Feeding an inference into net worth makes it drift silently.
Side by side, the same inference is a check: a gap means something was never logged.

Plan shows the gap and prefills the sheet with the expected figure, so confirming a
correct estimate is one tap.

Validated against real measured data before it shipped. With the anchor at the 27 Aug
reading it predicted the 28 Aug position **to the rupee** — ₹3,791.33 against a measured
₹3,791.33 — and flagged ₹419.24 of movement on 29 Aug that no transaction accounted
for. The second number is the point of the view.

**The anchor is an instant, not a day [0019].** `asset_snapshots.as_of` is a date, and
the view originally counted rows whose IST date was strictly after it — so confirming a
reading blinded the check for the rest of that day. A row logged afterwards was neither
inside the confirmed figure, measured before it existed, nor after the anchor. It
reappeared at midnight.

Caught on the live ledger. A ₹1,048.00 bill with a ₹264.00 share moved the position, the
screen flagged the gap, and the reading was confirmed — which re-anchored to that same
day. A ₹466.00 row logged afterwards moved nothing at all. This is [FIX-1] in the one
table that never got it, and `taken_at timestamptz` is the same fix: compare timestamps,
with no IST cast on either side.

`as_of` stays, and stays the key. It is what makes a second reading in one day correct
the first rather than accumulate, and what `v_net_worth` reports as staleness.

Backdating stays correct without special handling: a row dated on or before the anchor
is already inside the confirmed figure, so the filter excludes it. Writing a snapshot
on every log — the obvious alternative — would double-count exactly those rows, which
is why this is derived and not stored.

## The bank balance is checked, not trusted

`v_reconciliation` (migration 0018) is the same idiom as `v_splitwise_position`, with
the two sides swapped. There the confirmed reading *is* net worth and the derivation is
the check; here the derivation is the balance every screen shows and the confirmed
reading is the check.

`balance_reconciliations` has existed since 0001, held one hand-written row, and had no
reader and no writer. Plan's Bank row now opens a sheet: it prefills with the derived
balance, so agreeing is one tap, and saving writes `actual_minor` alongside a
`derived_minor` **re-read at write time** — the screen is as old as the last refresh,
and a derived side minutes stale reports an expense logged in between as leakage,
manufacturing the phantom the view exists to catch.

**Nothing here moves the balance, and that is the point.** PRD §7 calls this a
measurement rather than a correction. What escapes `v_account_balance` has no logging
moment — bank fees, interest, a card hold settling at a different amount, and above all
an expense simply never logged — and `delta_minor` is the size of that. Correcting the
balance to match would erase the only figure being collected. Under ~₹100 a month means
drift can be trusted; ₹2,000 means something structural is leaking, and it is worth
knowing in October rather than December.

Two figures the client cannot work out for itself. `days_since` is how stale the
reading is; `moved_since_minor` is how much has flowed through the account since it,
which is what decides whether a stale reading still means anything — a delta measured
six weeks and ₹40,000 ago says less than the same delta measured over ₹2,000. Both are
null when nothing has been confirmed, the same shape `v_splitwise_position` returns with
no snapshot, so the screen says "never checked" rather than rendering an invented zero.

The anchor is compared as `timestamptz`, with no IST cast — deliberately unlike
`v_splitwise_position`, whose anchor is a date. A reconciliation is stamped at the
instant you read the bank app, so that instant is the boundary; casting it to an IST
date would re-include everything logged earlier the same day, which is [FIX-1] in a
second place.

Insert, never upsert. Splitwise upserts because its snapshot is keyed by day, so a
second reading that day corrects the first; a reconciliation is stamped at an instant
and two in one day are two real measurements. Nothing is keyed on them, and the series
is what turns one delta into a trend.

## Being paid back

A group bill covered by you and squared within minutes is one event to you and two
movements to the ledger. `TxnSheet` offers "They paid me back" on any row where
`my_share_minor < amount_minor`, and it writes an ordinary settlement row rather than
a new column: money really did move twice, so the feed shows two rows, and a
`received_back_minor` column would be a second mechanism for settling alongside the
one that already exists.

| where it went | direction | `my_share` | `affects_balance` |
|---|---|---|---|
| your bank | credit | 0 | true |
| your hand, in cash | credit | 0 | **false** |

**The cash row is not reachable from the interface; the schema keeps it.** 0014 exists
for it and `v_splitwise_position` reads it correctly, but no settlement is taken in
cash, and an option nobody picks is only a way to mis-tap into a row whose money net
worth cannot see. Restoring it — or the barter — means adding it back to `SettleWay` and `SETTLE` in
`src/settle.ts` and offering it in the sheet, with no database change.

**Every settlement the app can write lands in the bank, so neither option asks how.**
A Splitwise barter — a debt cancelled against one running the other way, no money moving
— was offered and is gone, because the case it served barely exists and the way it
failed was invisible.

The common story is not a barter. You pay ₹900 for dinner and eat ₹450; a week later
they pay ₹600 for a cab and you eat ₹300. Splitwise nets those to ₹150 owed you — and so
does Droplet, unaided, because both rows were logged. A barter row on top subtracts the
same debt twice, which reads as being owed less and looks like nothing at all.

What remains is a debt cancelled by something **outside** the ledger: a gift, cash, a
bill never logged here. Confirming the Splitwise reading on Plan covers that, and covers
every other reason the number moved without Droplet knowing, which is the whole point of
that check.

**"It's come back" on a transaction asks nothing.** It records money arriving against a
specific bill, which leaves one answer, and a control with a single option is a question
with one answer.

Never `refund_of`. A refund nets against spend [FIX-9] and would undo the allowance
charge — but you ate your share; what came back was never yours. `my_share_minor = 0`
is what keeps it out of spend.

0012 forbade the cash row (`check (affects_balance or direction = 'debit')`) on the
grounds that "a credit that never arrived is not a thing". Wrong: it arrives, just not
into `SBI Expense`. 0014 drops that constraint. Cash you hold stays invisible to net
worth — it always was, there is no cash account — so this records the position
correctly without widening the existing gap. If cash ever needs tracking it is an
`accounts` row of type `cash`, not a column on `transactions`.

The figure offered is that bill's remainder, not a running outstanding balance:
settlement rows carry no link back to what they settle, so recording half today leaves
the row still offering the original remainder tomorrow. Deliberate — what you are owed
in total is `v_splitwise_position`'s job and it nets every settlement already.

## Refunds are corrections, not rows

`refund_of` exists and [FIX-9] knows how to net one, but nothing has ever been able to
write the column — not the Shortcut, not `/ingest`, not the app — so a returned
purchase had no expression. Logging the money back as "Money in" raises the bank and
leaves the allowance charged for something you no longer own.

So the row is corrected in place instead [0017]. `TxnSheet` has one **Correct this
entry** control carrying amount, share and delete together. That also puts the money
back in the week it was committed rather than the week the shop processed the return,
which is the more useful of the two for a weekly allowance.

`check (amount_minor > 0)` became `>= 0` to allow it. The guard is kept where it still
earns its place: **`/ingest` still refuses to create a zero amount**, because a freshly
logged nothing is always a typo — only an edit can reach zero, where it is deliberate
and visible on the screen making it. Negative stays refused; direction carries the sign.

`my_share_minor <= amount_minor` still holds, so lowering an amount past its share
lowers both in the same statement. `updateAmount` takes the current share for exactly
that reason, and the sheet says what will happen before you press anything.

A **committed** row is correctable too, and shows no share field. Its share always
equals its amount — the auto-poster writes both from the one figure on the rule — so a
second input would only be a way to make that untrue. Rent rising mid-lease, or a
recharge posting at the wrong price, used to need the Supabase table editor. Deleting
one is safe from the poster: `post_due_commitments` advances `next_due` and sets
`posted` when it writes, so a removed row is never written again — which is also what
makes it the row most worth confirming before removing, since nothing else notices it
is gone. A transfer leg is the one thing still not correctable: it is half of one
movement and nothing in the app can write the other half.

Delete confirms first. It is the only irreversible action in the app, the row is often
one tap from a mis-typed amount, and the nightly backup can be a day stale.

`TxnSheet` opens **one panel at a time**. Correcting and "It's come back" are different
jobs — this row was always wrong, versus a second real thing happened afterwards — and
both open at once put two full-width primary buttons on one screen with an explanation
sitting under whichever form you were not looking at. Opening either now closes the
other, and the closed one leaves the screen rather than sitting beneath an open form as
a second thing to press.

## One definition of a settlement received

`src/settle.ts` is the only place that knows what "they settled up" writes. It was
spelled out twice — in `TxnSheet` and in `AddSheet` — and the two copies had already
begun to disagree, filing the same event under different notes.

The wording is not the part that matters. It is that four fields move together and only
one of them varies: `direction` is always `credit`, `my_share_minor` is always 0 (never
`refund_of` — a refund nets against the week [FIX-9] and would hand back the allowance
charge, but you ate your share), `settles_split` is always true [0015], and
`affects_balance` is the single variable: bank is the one route that moves an account,
while netting inside Splitwise and cash in hand both leave it alone [0014].

## Money coming in

Three things happen between you and other people, and they touch different figures:

| | bank | allowance | position |
|---|---|---|---|
| you paid them back | falls | still | still |
| they settled what they owed | rises | still | **falls** |
| money in for any other reason | rises | still | still |

The allowance stays "still" for a routine credit, deliberately — but a genuine windfall
under that third row (not the stipend, not a settlement) is a change to the goal's
resource pool, not to spending, so it belongs in `baseline_weekly_minor` rather than
sitting inert in the balance. `scripts/change-goal-windfall.sql` is the manual, occasional
door for that — see "Goal changes applied".

The third is why `settles_split` exists [0015]. `v_splitwise_position` took **every**
credit as a settlement, which held while settlements were the only credits the app
could write — a stipend entered by hand would have knocked its own value off what you
are owed and left the check reporting a gap no transaction explained, the view
manufacturing exactly the phantom it exists to catch. Auto-posted income was never at
risk: it carries `recurring_rule_id` and the view excludes schedule links.

Nothing already on the row separated them. `my_share_minor` is zero for both, and the
category cannot decide it — inferring meaning from the category is what [invariant 2]
forbids, and "a settlement is always Food, Travel or Misc" is wrong the first time
someone settles a Groceries bill.

Default `false`, deliberately: an unflagged settlement leaves the position too high and
shows up as a gap you can see, while a credit wrongly treated as one drops the position
silently. Fail toward the visible error. A `check` refuses it on a debit, where the
position is already decided by the share.

## Two write paths

`/ingest` takes either credential and stamps `source` accordingly:

| Caller | Bearer | `source` |
|---|---|---|
| iPhone Shortcut | `INGEST_TOKEN` | `shortcut` |
| the PWA | signed-in user's Supabase JWT | `app` |

The shared secret is compared first, in constant time; only on a miss does the function
ask the auth server whether the bearer is a live session, so the Shortcut's path stays a
local comparison. The PWA cannot hold `INGEST_TOKEN` — Vite inlines every `VITE_*` value
into the bundle. `getUser()` verifies against the auth server rather than decoding the
JWT locally, so a revoked session is rejected even though its signature still checks.

`verify_jwt = false` in `config.toml` and must stay false: the gateway would otherwise
reject the Shortcut's bearer before the function ran.

The trigger that keeps the Shortcut honest covers both sources — `if new.source not in
('shortcut', 'app')`. Without that an app row could name a committed-only category and
land in drift.

**The Shortcut stays deliberately dumb.** Amount, category, done, under ten seconds —
that is the metric the product hangs on. Splits and friend-paid meals are rare and not
time-critical, so they live in the app's Add sheet, which has a keyboard and room to
explain itself. Do not add a share prompt to the Shortcut.

`updateShare` in `src/api.ts` is the one field the app rewrites directly through
supabase-js rather than `/ingest`: the endpoint only inserts, and for a friend-paid bill
you often do not learn your share until they update Splitwise days later.

## Decisions already made — do not reopen

- **Two food categories, not one and not three.** `Dinner` is the prepaid plan and is
  committed; `Food` is every other meal and is the discretionary lever. Merged, the
  largest discretionary line becomes unreadable.
- **Irregular, ~28-day and month-end items are dated rows in `planned_transactions`.**
  Over seventeen weeks a cadence engine earns nothing against twelve typed rows, and
  `day_of_month` cannot express "month end" anyway.
- **The auto-poster is pg_cron inside the database,** with `cron.job_run_details`
  exported by the weekly backup so a silently stopped scheduler shows up as an absent
  diff. pg_cron does not retry skipped runs and a paused project stops it with no alert.
- **Splitwise is tracked as a position AND, since 0012, per transaction.** The
  position still lives in `assets`/`asset_snapshots` and still drives net worth. What
  changed is that `my_share_minor` is now set truthfully rather than left equal to
  `amount_minor`, because the position alone could not fix a single week — see
  "Shared spend" below. The paragraph that follows is the reasoning as it stood before
  0012, kept because the bounded-error argument is still why the position is worth
  keeping at all. The net position
  lives as an `assets` row named `Splitwise`, snapshotted into `asset_snapshots`
  whenever it is checked. Drift then overstates spend by exactly `P − 3,232.00`, where
  `P` is the current position and ₹3,232.00 is the receivable baked into the frozen
  baseline on 25 Aug. That error is bounded by the swing size rather than by elapsed
  time, because group spending deliberately alternates — in credit, stop paying for the
  group; in debit, resume — so `P` oscillates instead of trending. The rejected
  alternative was editing `my_share_minor` per transaction: exact, but it requires
  knowing your share, and when someone else pays that number does not exist until they
  update Splitwise days later. Only `Misc`, `Travel` and `Food` are ever shared, so
  `Commute`, `Groceries`, `Shopping` and `Health` stay exact; the other three are upper
  bounds. Accepted knowingly — totals must reconcile, per-category precision need not.
- No email or SMS parsing — `gmail.readonly` has no per-sender scope.
- No native iOS (no Mac), no Plaid-style aggregator, no multi-user, no multi-currency.
- Static build, not server-rendered: the host stays interchangeable.
- ~~Correction UI at P0 is the Supabase table editor.~~ Superseded by 0017 and 0018:
  correcting an entry and reconciling the bank both live in the app now, because both
  were things that could not be recorded at all rather than things that were merely
  awkward. Still no admin screens beyond those two.

## Environment

`VITE_SUPABASE_ANON_KEY` is publishable and safe in the bundle — RLS is the boundary.
The **service key must never appear in a `VITE_`-prefixed variable**; Vite inlines every
`VITE_*` value into the client bundle. The service key lives in the Edge Function
environment and in GitHub Actions secrets, nowhere else.

Never use `localStorage` for financial data. Session tokens only; Supabase is the
source of truth.

## Ingest hardening

`request_id` is optional and caller-supplied. It is written to `external_id`, which
rides the existing partial unique index on `(account_id, external_id)`; re-sending the
same key returns `200` with `idempotent: true` and the row that already exists, so a
double tap cannot record the same expense twice. The key has to come from the caller —
two identical coffees on the same day are two real expenses, and only the caller knows
whether a second request is a retry or a second coffee.

`occurred_at` is strict ISO 8601 with a time and a zone, at most 24h ahead and 5 years
behind. `new Date()` reads `"Feb 30 2026"` as 2 March and accepts a mistyped year
without comment, and a future-dated row is not inert — the weekly view charges it
against the week it falls in [0005], so a typo quietly consumes an allowance you have
not reached.

Money is validated at the fetch boundary in `src/api.ts`, not coerced. `num()` turns a
malformed value into `0`, which would understate a total silently; `assertMoney` throws
instead, and Home's catch renders that as "Could not load" rather than a wrong number.
