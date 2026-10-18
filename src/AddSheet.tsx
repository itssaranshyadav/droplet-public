import { useState, type FormEvent } from "react";
import { logTransaction } from "./api";
import { SETTLE, SETTLE_PAID, settlementPaid, settlementReceived } from "./settle";
import { dmy, istDate } from "./money";
import { Effects, catColor, type Effect } from "./Bits";
import Sheet from "./Sheet";

/* Logging by hand, for the entries the Shortcut deliberately cannot express.
   ──────────────────────────────────────────────────────────────────────────
   The Action Button stays a three-tap path for the common case: you paid, it was
   all yours, done in under ten seconds. That is the metric the whole product hangs
   on, and hanging a "what was your share?" prompt on every coffee to serve the
   occasional split would have cost it.

   So the rare shapes live here instead, on a screen with a keyboard and room to
   explain itself. Three of them, from one question:

     you paid, all yours        amount, share defaults to amount
     you paid, part yours       amount, share
     someone else paid          amount IS your share, affects_balance false

   A one-off is NOT here. It briefly was, as a toggle on this form, and it does not
   belong: this sheet writes one row and changes nothing else, while a one-off moves
   the baseline and writes a goal_changes row. Two very different weights behind one
   Save button, with the heavier one a checkbox. It lives in Commitments now, beside
   the other things that move the goal [see "One-offs"].

   The third is the one that could not be recorded at all before [0012]. Nothing
   left your account, so the amount asked for is your share alone -- the friend's
   full bill is Splitwise's business.

   Nothing is computed here. The payload goes to /ingest, which owns the
   rupees-to-paise conversion [invariant 1] and every validation the Shortcut is
   held to.                                                                     */

// The seven the Shortcut offers, in its menu order. Committed categories are absent
// on purpose: they post themselves, and the guard trigger rejects them anyway.
const CATEGORIES = ["Food", "Commute", "Travel", "Groceries", "Shopping", "Health", "Misc"];

type Payer = "me" | "them";

// Today in IST, matching every other date boundary in this schema. The browser's
// own idea of today is one timezone away from being wrong.
const istToday = () => istDate(new Date().toISOString());

/* Backdating.
   ──────────────────────────────────────────────────────────────────────────
   The date that matters is the day you ATE, not the day the bill reached
   Splitwise -- the allowance buckets by the IST date of occurred_at, so this is
   what puts a friend-paid dinner in the week it belongs to rather than the week
   you found out about it. Often days apart.

   Sent only when it is not today. Leaving it off keeps the server's clock, which
   is a real timestamp rather than a date with a time invented for it. When it IS
   backdated the time is pinned to midday: the hour is unknowable after the fact,
   and midday is the one choice that cannot fall on the wrong side of the IST day
   boundary whatever the host's timezone. */
function occurredAtFor(date: string): string | undefined {
  return date === istToday() ? undefined : date + "T12:00:00";
}

function DateField({ id, value, onChange }: {
  id: string; value: string; onChange: (v: string) => void;
}) {
  const today = istToday();
  return (
    <>
      <label className="label" htmlFor={id}>When</label>
      <input id={id} className="input" type="date" value={value} max={today}
             onChange={(e) => onChange((e.target as HTMLInputElement).value)} />
      {value !== today && (
        <p className="sub">
          Backdated to {dmy(value)}. It counts toward that week, not this one.
        </p>
      )}
    </>
  );
}

export default function AddSheet({ onClose, onSaved }: {
  onClose: () => void;
  onSaved: () => void;
}) {
  const [amount, setAmount] = useState("");
  const [category, setCategory] = useState("Food");
  const [note, setNote] = useState("");
  const [payer, setPayer] = useState<Payer>("me");
  const [split, setSplit] = useState(false);
  const [share, setShare] = useState("");
  const [when, setWhen] = useState(istToday());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const amountNum = Number(amount);
  const shareNum = Number(share);
  const amountOk = amount.trim() !== "" && Number.isFinite(amountNum) && amountNum > 0;
  const shareOk = !split || payer === "them"
    || (share.trim() !== "" && Number.isFinite(shareNum) && shareNum >= 0 && shareNum <= amountNum);
  const canSave = amountOk && shareOk && !busy;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setErr(null);
    try {
      await logTransaction({
        amount: amountNum,
        category,
        note: note.trim() || undefined,
        // Someone else's card: the amount already IS the share, so sending one would
        // be redundant. A split you paid for sends both.
        my_share: payer === "me" && split ? shareNum : undefined,
        affects_balance: payer === "them" ? false : undefined,
        occurred_at: occurredAtFor(when),
      });
      onSaved();
      onClose();
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
      setBusy(false);
    }
  }

  return (
    <Sheet title="Add expense" onClose={onClose}
           subtitle={payer === "them"
             ? "Enter your share, not the whole bill"
             : "Anything the Shortcut can't say"}>
      <form onSubmit={submit}>
        <label className="label" htmlFor="amt">
          {payer === "them" ? "Your share, rupees" : "Amount, rupees"}
        </label>
        <input id="amt" className="input big num" type="text" inputMode="decimal"
               value={amount} placeholder="0.00" autoFocus
               onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />

        <p className="label" style={{ marginBottom: 8 }}>Category</p>
        {/* Wrapped rows, not a sideways scroll -- every category is on screen at
            once, so there is no gesture here for the sheet's drag-to-dismiss to
            compete with. */}
        <div className="chiprow wrap" role="group" aria-label="Category">
          {CATEGORIES.map((c) => (
            <button key={c} type="button"
                    className={"fchip cat" + (category === c ? " on" : "")}
                    aria-pressed={category === c}
                    onClick={() => setCategory(c)}>
              <span className="catdot" style={{ background: catColor(c) }} />
              {c}
            </button>
          ))}
        </div>

        <label className="label" htmlFor="note">Note</label>
        <input id="note" className="input" type="text" value={note} maxLength={200}
               placeholder="Optional"
               onChange={(e) => setNote((e.target as HTMLInputElement).value)} />

        <p className="label" style={{ marginBottom: 8 }}>Who paid?</p>
        <div className="segmented" role="group" aria-label="Who paid">
          <button type="button" className={payer === "me" ? "on" : ""}
                  aria-pressed={payer === "me"} onClick={() => setPayer("me")}>Me</button>
          <button type="button" className={payer === "them" ? "on" : ""}
                  aria-pressed={payer === "them"} onClick={() => setPayer("them")}>
            Someone else
          </button>
        </div>

        {payer === "me" && (
          <>
            <button type="button" className="toggle" aria-pressed={split}
                    onClick={() => setSplit(!split)}>
              <span className={"box" + (split ? " on" : "")} aria-hidden="true" />
              <span>Split — part of this was someone else's</span>
            </button>
            {split && (
              <>
                <label className="label" htmlFor="share">My share, rupees</label>
                <input id="share" className="input num" type="text" inputMode="decimal"
                       value={share} placeholder="0.00"
                       onChange={(e) => setShare((e.target as HTMLInputElement).value)} />
                {share.trim() !== "" && !shareOk && (
                  <p className="foot err">Your share cannot be more than the amount.</p>
                )}
              </>
            )}
          </>
        )}

        <DateField id="when" value={when} onChange={setWhen} />

        <Effects rows={expenseEffects(payer, split, shareOk ? shareNum : null)} />

        <button className="btn" disabled={!canSave}>{busy ? "Saving…" : "Save"}</button>
        {err && <p className="foot err" role="status">{err}</p>}
      </form>
    </Sheet>
  );
}

/* The same three figures the settle sheet names, in the same order. Amounts are
   said where the three differ from each other, because "falls" against "falls by
   your share" is the whole distinction between a split and an ordinary expense. */
function expenseEffects(payer: Payer, split: boolean, share: number | null): Effect[] {
  if (payer === "them") {
    // Their card. Nothing left the account; the share is still yours to eat, and
    // you now owe it to them [0012].
    return [
      { k: "Bank balance", v: "No change" },
      { k: "This week's allowance", v: "Falls by your share" },
      { k: "What you're owed", v: "Falls by your share" },
    ];
  }
  if (split) {
    // A share of zero is the whole bill lent, and it is how paying a friend back
    // is recorded now that the settle sheet no longer offers a debit. Saying
    // "falls by your share" of nothing would be true and unreadable.
    if (share === 0) {
      return [
        { k: "Bank balance", v: "Falls by the full amount" },
        { k: "This week's allowance", v: "No change" },
        { k: "What you're owed", v: "Rises by the full amount" },
      ];
    }
    return [
      { k: "Bank balance", v: "Falls by the full amount" },
      { k: "This week's allowance", v: "Falls by your share" },
      { k: "What you're owed", v: "Rises by the rest" },
    ];
  }
  return [
    { k: "Bank balance", v: "Falls" },
    { k: "This week's allowance", v: "Falls" },
    { k: "What you're owed", v: "No change" },
  ];
}

/* Money arriving. Two shapes, and both are credits.
   ──────────────────────────────────────────────────────────────────────────
     Settle     credit   bank rises, what you're owed falls
     Money in   credit   bank rises, and nothing else moves

   Neither touches the allowance. A settlement received is a credit with no
   `refund_of`, which v_txn_feed already excludes from spend [FIX-9] -- a refund
   would hand the allowance charge back, and you ate your share.

   The second exists because v_splitwise_position used to take EVERY credit as a
   settlement [0015]. A stipend entered by hand would have knocked its own value
   off what you're owed and left the check reporting a gap no transaction
   explained -- the view manufacturing the exact phantom it exists to catch.

   Settle is named for what it does rather than for the column it writes. Both
   options are credits, so "Credited" divided them by nothing; only one of them
   clears a debt, and that is the difference worth putting on a button.

   Neither asks how. Both reach the bank, so there is nothing left to choose --
   a barter on Splitwise was the other route and is gone; see settle.ts for the
   double-subtract that made it a trap rather than an option.

   "I settled" came back on 14 Sep 2026, and the sheet is called Settle up rather
   than Credits because of it -- one of the three is now a debit.

   It was removed once, for a reason that was right at the time: it wrote `debit,
   my_share 0, affects_balance true`, exactly what Add Expense writes for a split
   with a share of zero, and it forced the category to Misc where Add Expense let
   the meal be filed under what it was. A second door to one row, and the worse of
   the two.

   What that argument missed is that a door nobody can find is not a door. Paying
   a friend back through a form titled "Add expense", by typing a share of zero,
   is not something the interface ever says out loud -- and "where is the option to
   pay someone through Splitwise" was asked twice by the only person using this.
   The old objection is answered rather than accepted: this option asks for the
   category too, so nothing is lost by taking it.

   What Settle writes is settle.ts, shared with the same control on TxnSheet.
   The two used to hold a copy each, and had already begun to disagree on the
   note they wrote for one and the same event.                                 */
/* Two, both of them squaring a debt. "Money in" left for What's coming in
   [17 Sep 2026]: a stipend, a gift and a reimbursement are all income, and income
   had two doors -- one under a button called Settle up, where nothing is being
   settled. This sheet is now one idea rather than two. */
type Dir = "in" | "out";

export function SettleSheet({ onClose, onSaved }: {
  onClose: () => void; onSaved: () => void;
}) {
  const [dir, setDir] = useState<Dir>("in");
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  // Only the outgoing settlement files under a category -- the two credits are Misc by
  // construction [settle.ts]. Kept out of the way until that option is chosen.
  const [category, setCategory] = useState("Food");
  const [when, setWhen] = useState(istToday());
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const amountNum = Number(amount);
  const canSave = amount.trim() !== "" && Number.isFinite(amountNum) && amountNum > 0 && !busy;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setErr(null);
    try {
      // Only a settlement moves what you're owed. Money arriving for any other
      // reason leaves the position alone [0015], and that flag is the only thing
      // separating these two rows.
      await logTransaction(
        dir === "in"
          ? settlementReceived("bank", {
              amount: amountNum, note, occurred_at: occurredAtFor(when),
            })
          : settlementPaid({
              amount: amountNum, category, note, occurred_at: occurredAtFor(when),
            }));
      onSaved();
      onClose();
    } catch (e2) {
      setErr(e2 instanceof Error ? e2.message : String(e2));
      setBusy(false);
    }
  }

  return (
    <Sheet title="Settle up" onClose={onClose}
           subtitle="Squaring a debt, either way — never spending">
      <form onSubmit={submit}>
        <div className="segmented" role="group" aria-label="What happened">
          <button type="button" className={dir === "in" ? "on" : ""}
                  aria-pressed={dir === "in"} onClick={() => setDir("in")}>They paid me</button>
          <button type="button" className={dir === "out" ? "on" : ""}
                  aria-pressed={dir === "out"} onClick={() => setDir("out")}>I paid them</button>
        </div>

        <label className="label" htmlFor="samt">Amount, rupees</label>
        <input id="samt" className="input big num" type="text" inputMode="decimal"
               value={amount} placeholder="0.00" autoFocus
               onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />

        {dir === "out" && (
          <>
            <p className="label" style={{ marginBottom: 8 }}>Category</p>
            <div className="chiprow wrap" role="group" aria-label="Category">
              {CATEGORIES.map((c) => (
                <button key={c} type="button"
                        className={"fchip cat" + (category === c ? " on" : "")}
                        aria-pressed={category === c}
                        onClick={() => setCategory(c)}>
                  <span className="catdot" style={{ background: catColor(c) }} />
                  {c}
                </button>
              ))}
            </div>
            <p className="sub">
              What the original bill was, so it stays findable in the category filter.
              It files the row; it never decides what the row does [invariant 2].
            </p>
          </>
        )}

        <label className="label" htmlFor="snote">Note</label>
        <input id="snote" className="input" type="text" value={note} maxLength={200}
               placeholder="Optional"
               onChange={(e) => setNote((e.target as HTMLInputElement).value)} />

        <DateField id="swhen" value={when} onChange={setWhen} />

        <Effects rows={dir === "out" ? SETTLE_PAID.bank.effects : SETTLE.bank.effects} />
        {dir === "out" && (
          <p className="sub">
            Owed rises because a debt sits inside that one net figure as a negative,
            and paying it removes the negative. If the bill that created it was never
            logged here, confirm the Splitwise reading on Plan instead — there is
            nothing for this to cancel.
          </p>
        )}

        <button className="btn" disabled={!canSave}>{busy ? "Saving…" : "Save"}</button>
        {err && <p className="foot err" role="status">{err}</p>}
      </form>
    </Sheet>
  );
}
