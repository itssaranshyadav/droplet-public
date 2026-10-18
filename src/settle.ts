/* Squaring up, in both directions, in one place.
   ──────────────────────────────────────────────────────────────────────────
   This was written out twice -- once in TxnSheet, once in AddSheet -- and the
   two copies had already begun to disagree, using different notes for the same
   event. That is the shape of miss migration 0008 exists to prevent: the
   discretionary rule lived longhand in four places and an adversarial pass found
   all four differing on the same rows. A settlement is a smaller rule, and it
   drifts the same way.

   The part that matters is not the wording. It is that all four fields move
   together and only one of them varies:

     direction      credit, always -- money is coming to you
     my_share       0, always. This is what keeps it out of spend. Never
                    `refund_of`: a refund nets against the week [FIX-9] and would
                    hand back an allowance charge, but you ate your share, and
                    what came back was never yours.
     settles_split  true, always. Without it v_splitwise_position leaves what you
                    are owed untouched and the money reads as income [0015].
     affects_balance  the ONLY variable. Bank moves the account; a barter netted
                    inside Splitwise does not, because no money moved at all. */

import type { LogInput } from "./api";
import type { Effect } from "./Bits";

/* One way, and the type stays a union of one on purpose: it names the axis these
   payloads vary on, which is `affects_balance` and nothing else.

   Two routes were removed from the interface, neither from the schema.
   v_splitwise_position reads both correctly and 0014 exists for the first;
   restoring either means adding it here and to SETTLE, and offering it in the
   sheet, with no database change.

     cash       a credit with affects_balance false. No settlement is taken in
                cash, and an option nobody picks is only a way to mis-tap into a
                row whose money net worth cannot see.

     splitwise  a barter: a debt cancelled against one running the other way,
                inside Splitwise, with no money moving. Removed because the case
                it serves barely exists and the way it fails is invisible.

                The common story is not a barter at all. You pay 900 for dinner
                and eat 450 of it; a week later they pay 600 for a cab and you
                eat 300. Splitwise nets those to 150 owed you -- and so does
                Droplet, on its own, because both rows were logged. Add a barter
                row on top of that and the same debt is subtracted twice, which
                reads as being owed less and looks like nothing at all.

                What is left is a debt cancelled by something OUTSIDE the ledger
                -- a gift, cash, a bill never logged here. Confirming the
                Splitwise reading on Plan covers that, and covers every other
                reason the number moved without Droplet knowing, which is what
                that check is for. */
export type SettleWay = "bank";

/* The other direction, added 14 Sep 2026.
   ──────────────────────────────────────────────────────────────────────────
   Paying a friend back was reachable only as Add Expense with a share of zero. The
   row it wrote was right; nothing about it was findable. "Where is the option to pay
   someone through Splitwise" is the question that made the case -- asked by the one
   person the app is built for, twice.

   The row is unchanged, to the column. What changes is the door.

     direction        debit -- money is leaving
     my_share         0, always. None of this was your consumption: you ate your share
                      on the day of the meal and it was charged then. This is what
                      keeps a settlement out of every spend total and off the
                      allowance [invariant: "you settle up" in Shared spend].
     settles_split    NOT set. 0015's check refuses it on a debit, and rightly: on a
                      debit the position is already decided by the share, because
                      v_splitwise_position reads `amount - my_share` and a share of
                      zero means the whole amount moves.
     affects_balance  true. The money really left the account.

   The position RISES by the full amount, which reads backwards and is not. What you
   are owed is one net figure across everyone; a debt sits inside it as a negative, and
   clearing it removes the negative. In a round example, owe someone 1,000 while
   others owe you 5,000 and the net is 4,000; paying the debt raises the net to 5,000.

   It only lands correctly when the bill that created the debt was logged here. If it
   only ever existed in the Splitwise app there is no negative to cancel, and this
   overstates the position by the whole amount -- that case is Plan's reading, not a
   transaction.

   THE CATEGORY IS STILL ASKED FOR. That is the whole reason the previous "I paid"
   button was removed [see AddSheet]: it forced Misc, where Add Expense let the meal be
   filed under what it was and found again in the category filter. A second door is an
   improvement only if it is not the worse one. */
export type SettlePaidWay = "bank";

/* `effects` is what the screen shows: the three figures a row can touch, named
   in the same order every time, with "No change" written out rather than left
   off. `note` is what goes in the ledger. There is no prose any more -- the
   sentences each named the two figures their own case made interesting and
   stayed quiet about the third, so the allowance, which no settlement ever
   moves, was the one least often said. */
export const SETTLE: Record<SettleWay,
  { label: string; note: string; effects: Effect[] }> = {
  bank: {
    label: "Bank",
    note: "Settled up, received",
    effects: [
      { k: "Bank balance", v: "Rises" },
      { k: "This week's allowance", v: "No change" },
      { k: "What you're owed", v: "Falls" },
    ],
  },
};

export const SETTLE_PAID: Record<SettlePaidWay,
  { label: string; note: string; effects: Effect[] }> = {
  bank: {
    label: "Bank",
    note: "Settled up, paid",
    effects: [
      { k: "Bank balance", v: "Falls by the full amount" },
      { k: "This week's allowance", v: "No change" },
      { k: "What you're owed", v: "Rises by the full amount" },
    ],
  },
};

/* What paying someone back writes. The same four fields as settlementReceived, with
   direction and my_share doing the work -- which is why both live in this file and
   neither is spelled out at a call site. */
export function settlementPaid(
  o: { amount: number; category?: string; note?: string; occurred_at?: string },
): LogInput {
  return {
    amount: o.amount,
    category: o.category ?? "Misc",
    direction: "debit",
    // Zero, so it reaches no spend total and no week [invariant 4's sibling]. Never a
    // negative amount and never a credit: the money left, and the direction says so.
    my_share: 0,
    affects_balance: true,
    note: o.note?.trim() || SETTLE_PAID.bank.note,
    occurred_at: o.occurred_at,
  };
}

/* The payload. `for` names the bill being settled when there is one, which is the
   only difference between recording this from a transaction and recording it from
   the add sheet -- and it is a note, not a link: settlement rows carry no reference
   to what they settle, deliberately, because what you are owed in total is
   v_splitwise_position's job and it nets every settlement already.            */
export function settlementReceived(
  way: SettleWay,
  o: { amount: number; category?: string; note?: string; for?: string | null;
       occurred_at?: string },
): LogInput {
  return {
    amount: o.amount,
    // Misc unless the caller knows better. The category cannot decide anything here
    // [invariant 2]; it is only what the row files under.
    category: o.category ?? "Misc",
    direction: "credit",
    my_share: 0,
    settles_split: true,
    affects_balance: way === "bank",
    note: o.note?.trim() || SETTLE[way].note + (o.for ? " for " + o.for : ""),
    occurred_at: o.occurred_at,
  };
}
