import { useEffect, useState, type FormEvent } from "react";
import { dmy, inrExact, istDate, istTime, mondayOf, num, twoDecimals, weekday } from "./money";
import { changeTransactionDate, deleteCommittedPayment, deleteTransaction, fetchPaymentCommitment,
         logTransaction, setOneOff, updateAmount, updateShare,
         type PaymentCommitment, type Txn } from "./api";
import { settlementReceived } from "./settle";
import { Effects, Glyph, Icon } from "./Bits";
import Sheet from "./Sheet";

/* The detail sheet is where the mechanism gets explained -- once, for the row
   you asked about, instead of nine grey paragraphs sitting permanently in the
   layout of three screens. */
/* `startsOn` is the Monday the usual week counts from (forecast_settings.starts_on). A
   row dated before it is in the ledger and the bank, and in no week. */
export default function TxnSheet({ t, startsOn, onClose, onSaved }: {
  t: Txn; startsOn: string; onClose: () => void; onSaved: () => void;
}) {
  const amt = num(t.amount_minor);
  const share = num(t.my_share_minor);
  const d = istDate(t.occurred_at);
  const inWeeks = d >= startsOn;
  const explanation = explain(t, inWeeks);

  /* One panel at a time.
     Both disclosures could be opened at once, which put two full-width primary
     buttons on one screen and an explanation under whichever form the reader was
     not looking at. They are different jobs -- this row is wrong, versus a second
     real thing happened afterwards -- so opening either closes the other, and the
     one left closed stays out of the way entirely rather than sitting beneath an
     open form as a second thing to press. */
  const [panel, setPanel] = useState<null | "correct" | "back">(null);

  // A transfer leg is half of one movement; correcting it alone would leave the
  // pair unbalanced, and nothing in the app can write the other half.
  const canCorrect = !t.is_transfer;
  const canPayBack = t.is_discretionary && t.affects_balance && amt > share;
  // Money going out that no recurring rule posted, and with a share to commit [0050].
  const canOneOff = t.direction === "debit" && !t.is_transfer && !t.recurring_rule_id
    && share > 0;

  return (
    <Sheet onClose={onClose} title={t.note ?? t.category_name ?? "Transaction"}
           subtitle={
             // The title falls back to the category, so repeating it below gave
             // "Rent / Rent · Tue 1 Sep".
             (t.note && t.category_name ? t.category_name + " · " : "")
             + `${weekday(d)} ${dmy(d)}, ${istTime(t.occurred_at)}`
           }>
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 13, margin: "16px 0 4px" }}>
        <Glyph name={t.category_name} discretionary={t.is_discretionary} large />
        {/* Same hue as the row this opened from. The feed says which way the money
            went and the detail must not say something else about the same figure. */}
        <span style={{ marginLeft: "auto" }}
              className={"num tamt lg " + (t.direction === "credit" ? "credit" : "debit")}>
          {t.direction === "credit" ? "+" : ""}{inrExact(amt)}
        </span>
      </div>

      {t.direction === "debit" && (
        <>
          <div className="srow"><span className="k">Left your account</span>
            <span className="v num">
              {t.affects_balance ? inrExact(amt) : "Nothing — someone else paid"}
            </span></div>
          <div className="srow"><span className="k">Your share</span>
            <span className="v num">{inrExact(share)}</span></div>
        </>
      )}
      {/* Kept to two or three words: the explanation is the block below, and a
          sentence here wrapped the label onto its own line. */}
      <div className="srow"><span className="k">Counts toward</span>
        <span className="v">
          {t.counts_spend && inWeeks ? `Week of ${dmy(mondayOf(d))}` : "Nothing"}
        </span></div>

      {canOneOff && <OneOffSwitch t={t} onSaved={onSaved} />}

      {/* Only the rows whose behaviour is not obvious from the lines above. An
          ordinary expense would only repeat the Counts toward row. */}
      {explanation && <p className="why">{explanation}</p>}

      {canCorrect && panel !== "back" && (
        <>
          <button type="button" className="disclose" aria-expanded={panel === "correct"}
                  onClick={() => setPanel(panel === "correct" ? null : "correct")}>
            <span>Correct this entry</span>
            <Icon name="down" />
          </button>
          {panel === "correct" && <Correct t={t} startsOn={startsOn} onSaved={onSaved} onGone={onClose} />}
        </>
      )}

      {canPayBack && panel !== "correct" && (
        <>
          {panel === null && (
            <p className="sub">
              {inrExact(amt - share)} owed to you, and already counted as owed.
              Nothing to do until it arrives.
            </p>
          )}
          <button type="button" className="disclose" aria-expanded={panel === "back"}
                  onClick={() => setPanel(panel === "back" ? null : "back")}>
            <span>It's come back</span>
            <Icon name="down" />
          </button>
          {panel === "back" && <PaidBack t={t} owed={amt - share} onSaved={onSaved} />}
        </>
      )}
    </Sheet>
  );
}

/* One-off, as a switch [0050, 17 Dec 2026, by request: "Just a toggle... like Apple's
   toggles in the settings"]. A payment logged through the Shortcut arrives discretionary
   [invariant 3]; this is where it is reclassified after the fact. On takes it out of the
   usual week [invariant 4], off puts it back; the bank, the share and the date stay. The
   switch moves at once and goes back if the database refuses. */
function OneOffSwitch({ t, onSaved }: { t: Txn; onSaved: () => void }) {
  const [on, setOn] = useState(t.planned_transaction_id !== null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  useEffect(() => { setOn(t.planned_transaction_id !== null); }, [t.planned_transaction_id]);

  async function flip() {
    if (busy) return;
    const next = !on;
    setOn(next);
    setBusy(true);
    setErr(null);
    try {
      await setOneOff(t.id, next);
      onSaved();
    } catch (e) {
      setOn(!next);
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="srow switchrow">
        <span className="k" id={`oneoff-${t.id}`}>One-off</span>
        <button type="button" role="switch" aria-checked={on} aria-labelledby={`oneoff-${t.id}`}
                className="switch" disabled={busy} onClick={flip}>
          <span className="knob" />
        </button>
      </div>
      {err && <p className="foot err" role="status">{err}</p>}
    </>
  );
}

function explain(t: Txn, inWeeks: boolean): string | null {
  if (t.is_transfer) {
    return "Transfer between your own accounts. Money moved, nothing spent — so it "
      + "is out of every spend total.";
  }
  if (!t.is_discretionary) {
    // A schedule link on a CREDIT is income, not a committed expense -- and
    // [0003] only auto-posts debits, so a linked credit was always logged by
    // hand [income-link-fix], never "posted itself".
    return t.direction === "credit"
      ? "Linked income. Recorded by hand against its own recurring rule — "
        + "income never auto-posts, only committed spend does. It isn't spending, "
        + "so it's in no week."
      : "Committed. It carries a schedule link"
        + (t.source === "autopost" ? " and posted itself on its due date. " : ". ")
        + "Bills and one-offs are kept out of your usual week, so one big payment "
        + "can't make every week after it look expensive.";
  }
  if (!t.affects_balance) {
    return "Someone else paid. Nothing left your account. The share was still yours "
      + "to eat, so it counts toward this week in full.";
  }
  if (t.direction === "debit" && num(t.my_share_minor) === 0) {
    return "Settling up. Money moved, none of it spending. What it covered was "
      + "charged on the day you used it; charging it again counts it twice.";
  }
  if (t.direction === "credit") {
    // Three shapes, not two [invariant: settles_split decides the position,
    // never the category]. Lumping all three into "a settlement" told a
    // stipend or a gift it was clearing a debt it never touched.
    if (t.counts_spend) {
      return "Refund of a discretionary expense. Nets against the week it falls in, "
        + "and raises what is left.";
    }
    if (t.refund_of) {
      return "Refund of a committed expense. That money was never in a week, so "
        + "returning it isn't netted against one.";
    }
    return t.settles_split
      ? "A settlement — someone squaring up what they owed you. Reduces what "
        + "you're owed, not your spend."
      : "Money in — a stipend, gift, or reimbursement, not a settlement. It "
        + "doesn't reduce spend, and it doesn't move what you're owed either.";
  }
  if (!inWeeks) {
    return "Dated before your usual week starts counting, so it's in your balance "
      + "and in no week.";
  }
  // The ordinary case explains nothing the rows above have not already said.
  return null;
}


/* Correcting an entry.
   ──────────────────────────────────────────────────────────────────────────
   One control, not three. Amount, share and delete were arriving as separate
   stacked forms, each correct alone and incoherent together: two full-width
   primary buttons on one screen, an explanatory paragraph sitting under the
   wrong one, and the same two figures restated three times in 1020px of sheet.
   They are all the same job -- this row is wrong, fix it -- so they are one
   disclosure with one Save.

   Amount is editable because refunds are not. `refund_of` exists and [FIX-9]
   knows how to net one, but nothing could ever write it, so a returned purchase
   had no expression. Correcting the row in place also puts the money back in
   the week it was committed rather than the week the shop processed it.

   Share follows the amount down. `my_share_minor <= amount_minor` is a table
   constraint, and you cannot have eaten more than the bill -- so lowering the
   amount past the share lowers both, in one statement, and says so before you
   press anything.

   A COMMITTED row is correctable too, and shows no share field. Its share always
   equals its amount -- the auto-poster writes both from the one figure on the
   rule -- so a second input would only be a way to make that untrue. Rent rising
   mid-lease, or a recharge posting at the wrong price, previously needed the
   Supabase table editor. Deleting one is safe from the poster:
   post_due_commitments advances `next_due` and sets `posted` when it writes, so a
   removed row is never written again -- which is also what makes it the row most
   worth confirming before removing, since nothing else will notice it is gone.

   Delete asks first. It is the only irreversible thing in the app, the row is
   often one tap from a mis-typed amount, and the nightly backup is up to
   24 hours stale.

   The date moves too [0049]. Only the day: the time of day is kept, so a row
   keeps its place within a day. Its week follows the date by itself, because
   every week is computed from occurred_at, and the line under the field says
   which week that is before Save. A row a recurring rule posted keeps its date
   (Income and balance_on read it as the rule's occurrence), so it has no field. */
function Correct({ t, startsOn, onSaved, onGone }: {
  t: Txn; startsOn: string; onSaved: () => void; onGone: () => void;
}) {
  const amt = num(t.amount_minor);
  const share = num(t.my_share_minor);
  // Committed rows carry share = amount by construction, so the share tracks the
  // amount here rather than being asked for.
  const tracks = !t.is_discretionary;
  const [amount, setAmount] = useState((amt / 100).toFixed(2));
  const origDate = istDate(t.occurred_at);
  const today = istDate(new Date().toISOString());
  const canMove = !t.recurring_rule_id;
  const [date, setDate] = useState(origDate);
  const dateOk = /^\d{4}-\d{2}-\d{2}$/.test(date) && date <= today;
  const moved = dateOk && date !== origDate;
  const [value, setValue] = useState((share / 100).toFixed(2));
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  /* The commitment this payment belongs to, if any [0038]. undefined while it loads,
     null when there is none to ask about, "failed" when it could not be read. A one-off
     is three records and deleting the payment alone leaves the other two; a payment to
     a schedule that posts itself (rent) has no such row, and a pot payment is just a
     draw. */
  const plannedId = t.recurring_rule_id ? null : t.planned_transaction_id;
  const [commitment, setCommitment] = useState<PaymentCommitment | null | undefined | "failed">(
    plannedId ? undefined : null);
  useEffect(() => {
    if (!plannedId) return;
    let live = true;
    void fetchPaymentCommitment(plannedId)
      .then((c) => { if (live) setCommitment(c); })
      .catch(() => { if (live) setCommitment("failed"); });
    return () => { live = false; };
  }, [plannedId]);
  const found = commitment != null && commitment !== "failed" ? commitment : null;
  const choosing = found !== null && !found.isPot && found.payments === 1;
  /* Keeping it scheduled puts the row back as a plain payment of its planned amount,
     and the planned row holds only the share. A payment that was split, or paid on
     Splitwise from an item that cannot say so when it is posted again, would come back
     as something else [0039]; for those the only route is cancel and add it again. */
  const keepable = found !== null
    && share === amt && (t.affects_balance || found.splitwisePayable);

  const a = Number(amount);
  const v = tracks ? a : Number(value);
  const amountOk = twoDecimals(amount) && Number.isFinite(a) && a >= 0;
  const shareOk = tracks || (twoDecimals(value) && Number.isFinite(v) && v >= 0);
  const valid = amountOk && shareOk && (!canMove || dateOk);
  // What the share will actually become, which is not always what is typed.
  const effectiveShare = valid && v > a ? a : v;
  const clamped = valid && !tracks && v > a;

  async function save(e: FormEvent) {
    e.preventDefault();
    if (!valid) return;
    setBusy(true);
    setMsg(null);
    try {
      // Amount first: it carries the clamp, so a share above the new amount is
      // already corrected by the time updateShare runs and cannot be rejected.
      if (Math.round(a * 100) !== amt) await updateAmount(t.id, a, Math.round(v * 100));
      if (Math.round(effectiveShare * 100) !== share) await updateShare(t.id, effectiveShare);
      if (canMove && moved) await changeTransactionDate(t.id, date);
      setMsg({ ok: true, text: "Saved" });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  async function remove(cancel = false) {
    setBusy(true);
    setMsg(null);
    try {
      // A payment that belongs to a scheduled item goes through the database function,
      // which settles the commitment behind it in the same transaction [0038].
      if (plannedId) await deleteCommittedPayment(t.id, cancel);
      else await deleteTransaction(t.id);
      onSaved();
      onGone();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
      setBusy(false);
    }
  }

  return (
    <form onSubmit={save} style={{ marginTop: 8 }}>
      <label className="label" htmlFor="amt-edit">Amount, rupees</label>
      <input id="amt-edit" className="input num" type="text" inputMode="decimal"
             value={amount} autoFocus
             onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />

      {!tracks && (
        <>
          <label className="label" htmlFor="share-edit">My share, rupees</label>
          <input id="share-edit" className="input num" type="text" inputMode="decimal"
                 value={value}
                 onChange={(e) => setValue((e.target as HTMLInputElement).value)} />
        </>
      )}

      {tracks && (
        <p className="sub">
          {t.direction === "credit"
            ? "Linked income, so your share follows the amount. Either way it "
              + "is in no week — only your balance."
            : "Committed, so your share follows the amount. Either way it is in "
              + "no week — only your balance."}
        </p>
      )}
      {canMove && (
        <>
          <label className="label" htmlFor="date-edit">Date</label>
          <input id="date-edit" className="input" type="date" value={date} max={today}
                 onChange={(e) => setDate((e.target as HTMLInputElement).value)} />
          {moved && (
            <p className="sub">
              {t.counts_spend
                ? date >= startsOn
                  ? `Counts toward the week of ${dmy(mondayOf(date))} instead.`
                  : "Before your usual week starts counting, so it will count toward no week."
                : "It moves to that day. It isn't in any week either way."}
            </p>
          )}
          {!dateOk && date !== "" && <p className="foot err">Pick a day up to today.</p>}
        </>
      )}

      {clamped && (
        <p className="sub">
          Share drops to {inrExact(Math.round(a * 100))}. It cannot exceed the amount.
        </p>
      )}
      {valid && a === 0 && (
        <p className="sub">
          Zero takes it out of your spending and keeps the row. Returned in full?
          Delete it instead.
        </p>
      )}
      {(!amountOk && amount.trim() !== "") || (!shareOk && value.trim() !== "") ? (
        <p className="foot err">Both must be a number, zero or more.</p>
      ) : null}

      <button className="btn" disabled={!valid || busy}>{busy ? "Saving…" : "Save"}</button>

      {!confirming ? (
        <button type="button" className="btn quiet" disabled={busy}
                onClick={() => setConfirming(true)}>Delete this entry</button>
      ) : (
        <>
          <p className="foot">
            Permanent. The nightly backup can be a day behind, so there may be
            nothing to restore from.
            {/* Only a debit's schedule has actually moved on -- next_due on a
                CREDIT rule never advances [0003], and Income infers "received"
                from this row's mere existence, so deleting a linked credit
                un-receives it rather than freeing anything from a schedule. */}
            {tracks && (t.direction === "credit"
              ? " Income never auto-posts, so nothing was freed by logging this — "
                + "deleting it just puts the occurrence back as unreceived in Income."
              : t.recurring_rule_id
                ? " Its schedule has moved on, so it will not post again."
                : "")}
          </p>
          {commitment === undefined && <p className="sub">Checking what this belongs to…</p>}
          {commitment === "failed" && (
            <p className="foot err">
              Could not check what this belongs to. Deleting it now will put the
              commitment back on the pending list.
            </p>
          )}
          {choosing && found ? (
            <>
              <p className="sub">
                This is the payment for “{found.name}”. Is it still owed?
              </p>
              <button type="button" className="btn quiet" disabled={busy}
                      onClick={() => remove(true)}>
                {busy ? "Deleting…" : "Delete and cancel it"}
              </button>
              {keepable ? (
                <button type="button" className="btn second" disabled={busy}
                        onClick={() => remove(false)}>
                  {busy ? "Deleting…" : "Delete, keep it scheduled"}
                </button>
              ) : (
                <p className="sub">
                  It was split or paid on Splitwise, so it cannot go back on the list
                  as it was. Cancel it and add it again.
                </p>
              )}
            </>
          ) : commitment === undefined ? null : (
            <button type="button" className="btn quiet" disabled={busy}
                    onClick={() => remove(false)}>
              {busy ? "Deleting…" : "Yes, delete it"}
            </button>
          )}
          <button type="button" className="btn second"
                  disabled={busy} onClick={() => setConfirming(false)}>Keep it</button>
        </>
      )}

      {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
    </form>
  );
}

/* "It's come back" — a settlement, recorded from the bill it settles.
   ──────────────────────────────────────────────────────────────────────────
   Separate from Correct above, and deliberately so. Correcting says the row was
   always wrong; this says a second, real thing happened afterwards. Money moved
   twice, so the feed shows two rows.

   Doing nothing is the correct action while a bill is still outstanding:
   v_splitwise_position adds `amount - share` the moment the row is written, so
   the remainder is already counted as owed. The collapsed state says so, because
   a control that looks like a required field invites recording a receipt that has
   not happened -- which takes the debt off the position while the money is still
   outside.

   One route, so no question is asked. This sheet records money that arrived
   against a specific bill, and there is only one place it arrives: the bank.

   Netting a debt inside Splitwise is not a settlement this sheet can record --
   no money moved, so there is no row to write, and writing one would take the
   debt off the DERIVED position while the confirmed reading stayed put,
   manufacturing a gap that no transaction explains. That is the signal the check
   exists to give. Netting belongs in the Splitwise reading, on its wallet card.

   Cash is gone from the interface everywhere [0014 stands in the schema]: no
   settlement is taken in cash, and an option nobody picks is only a way to
   mis-tap into a row whose money net worth cannot see.

   What the row IS -- a credit, share zero, settles_split, and which of the three
   routes moves the bank -- lives in settle.ts. It was written out here and again
   in the add sheet, and the two copies had already begun to disagree.

   The figure offered is this bill's remainder, not a running outstanding
   balance: settlement rows carry no link back to what they settle, so recording
   half today leaves this row offering the original remainder tomorrow. What you
   are owed in total is v_splitwise_position's job and it nets every settlement
   already.                                                                    */
function PaidBack({ t, owed, onSaved }: { t: Txn; owed: number; onSaved: () => void }) {
  const [value, setValue] = useState((owed / 100).toFixed(2));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const n = Number(value);
  const valid = value.trim() !== "" && Number.isFinite(n) && n > 0 && n * 100 <= owed + 0.5;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!valid) return;
    setBusy(true);
    setMsg(null);
    try {
      await logTransaction(settlementReceived("bank", {
        amount: n,
        category: t.category_name ?? undefined,
        for: t.note,
      }));
      setMsg({ ok: true, text: "Recorded" });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} style={{ marginTop: 8 }}>
      <p className="sub" style={{ marginTop: 0 }}>
        Only money that has reached you. While it is still owed, Droplet counts it
        already.
      </p>
      <label className="label" htmlFor="back">How much came back, rupees</label>
      <input id="back" className="input num" type="text" inputMode="decimal"
             value={value} autoFocus
             onChange={(e) => setValue((e.target as HTMLInputElement).value)} />
      {value.trim() !== "" && !valid && (
        <p className="foot err">Must be more than zero and at most {inrExact(owed)}.</p>
      )}

      <Effects rows={[
        { k: "Bank balance", v: "Rises" },
        { k: "This week's spending", v: "No change" },
        { k: "What you're owed", v: "Falls" },
      ]} />
      <p className="foot">Part of it is fine.</p>

      <button className="btn" disabled={!valid || busy}>{busy ? "Saving…" : "Record it"}</button>
      {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
    </form>
  );
}
