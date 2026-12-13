import { useEffect, useState, type FormEvent } from "react";
import { dmy, inrExact, istDate, num, rupeesToPaise, twoDecimals } from "./money";
import {
  addCommittedExpense, cancelRecurringRule, changePlannedAmount,
  deletePendingCommitment, fetchPendingCommitments, fetchPlannedSiblings, fetchPots,
  fetchRecurringRules, logPotPayment, reschedulePendingCommitment, stopPlannedSeries,
  type AmountChange, type PlannedCommitment, type PlannedSibling, type Pot,
  type RecurringRule,
} from "./api";
import { Effects, ListRow, catColor } from "./Bits";
import Sheet from "./Sheet";

/* Commitments: what is committed, and when.
   Recurring rules post themselves; scheduled one-offs are posted here by hand [0034].
   ──────────────────────────────────────────────────────────────────────────
   The Supabase table editor used to be the only way to add or cancel a
   recurring rule or a one-off planned commitment. Both are here now. None of it
   reaches the usual week: committed spend carries a link column, and
   v_txn_feed.counts_spend is false for every row that does [invariant 2].

   Two lists, one add button. Cancelling a recurring rule and removing an
   unposted one-off are the same action underneath (stop a future debit, free
   what it would have cost), so they sit behind the same disclosure pattern
   TxnSheet already uses for "Correct this entry" -- one tap to reveal what it
   does, one more to do it, no separate preview step, because unlike typing an
   amount there is nothing here to preview: the number is already fixed. */

const CATEGORIES = ["Rent", "Dinner", "Subscriptions", "Rentals", "Food", "Commute",
                     "Travel", "Groceries", "Shopping", "Health", "Misc"];

/* The same three figures, in the same order, as every other form that writes a row
   [see Bits.tsx]. A pot payment is the clearest case for saying the middle one out
   loud: the whole point of the pot is that spending out of it changes nothing about
   what is left to spend this week. */
const potEffects = (onSplitwise: boolean) => [
  { k: "Bank balance", v: onSplitwise ? "No change" : "Falls by what you paid" },
  { k: "This week's spending", v: "No change" },
  { k: "What you're owed", v: onSplitwise ? "Falls by your share" : "No change" },
];

const CADENCE_LABEL: Record<string, string> = {
  monthly: "Monthly", weekly: "Weekly", yearly: "Yearly",
};

/* Adding a one-off is not in here any more [17 Sep 2026]. It had its own button at
   the top of this sheet for a day, and then got its own button on Today -- two doors
   to one form, one of them behind a word nobody opens looking for a flight. This
   sheet is what already exists; adding is somewhere you already are. */
export default function CommitmentsSheet({ onClose, onSaved }: {
  onClose: () => void; onSaved: () => void;
}) {
  const [rules, setRules] = useState<RecurringRule[] | null>(null);
  const [pending, setPending] = useState<PlannedCommitment[] | null>(null);
  const [pots, setPots] = useState<Pot[] | null>(null);
  // Only meaningful for the open pot, reset with it, exactly as newDate/postTime are.
  const [draw, setDraw] = useState("");
  const [drawDate, setDrawDate] = useState("");
  // Someone else paid, on Splitwise [0037]. Pots and pending rows each have their own
  // because only one row is open at a time and each resets when it opens.
  const [potSplit, setPotSplit] = useState(false);
  const [onSplitwise, setOnSplitwise] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  // The row whose "Stop repeating" has been pressed once and is asking to confirm.
  const [stopping, setStopping] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // Only meaningful for the currently open pending row -- reset whenever a
  // different row (or none) is opened, in the same effect that opens it.
  const [newDate, setNewDate] = useState("");
  const [postTime, setPostTime] = useState("");
  /* The amount is a forecast [0036]: what is typed here is what gets posted, and a
     change from the planned figure is logged. */
  const [amount, setAmount] = useState("");
  const [following, setFollowing] = useState(false);
  // Arrives late and is tagged with the row it was asked about, so a slow reply for a
  // row that has since been closed is never read as the current one's.
  const [sibFor, setSibFor] = useState<{ id: string; rows: PlannedSibling[] } | null>(null);

  function openPending(p: PlannedCommitment) {
    const opening = openId !== p.id;
    setOpenId(opening ? p.id : null);
    setStopping(null);
    if (opening) {
      setNewDate(p.expected_on);
      setPostTime(new Date().toLocaleTimeString("en-GB",
        { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
      setAmount((num(p.amount_minor) / 100).toFixed(2));
      setOnSplitwise(false);
      setFollowing(false);
      setSibFor(null);
      // Best-effort: without the siblings the "and the later ones" tick just is not
      // offered, and the change itself is unaffected.
      void fetchPlannedSiblings(p.id)
        .then((rows) => setSibFor({ id: p.id, rows }))
        .catch(() => setSibFor({ id: p.id, rows: [] }));
    }
  }

  const openRow = pending?.find((x) => x.id === openId) ?? null;
  const siblings = sibFor && sibFor.id === openId ? sibFor.rows : [];
  const typedMinor = rupeesToPaise(amount);
  const amountChanged = openRow !== null && typedMinor !== null && typedMinor > 0
    && typedMinor !== num(openRow.amount_minor);
  // Only the items that are ever shared offer the choice [0037].
  const sw = openRow !== null && openRow.splitwise_payable && onSplitwise;
  const postMinor = typedMinor !== null && typedMinor > 0 ? typedMinor
    : openRow ? num(openRow.amount_minor) : null;
  function changeMsg(r: AmountChange, posted: boolean): string {
    const head = (posted ? "Posted " : "Saved ") + inrExact(r.newMinor);
    const was = r.rowsChanged > 0
      ? ` (was ${inrExact(r.oldMinor)}`
        + (r.rowsChanged > 1 ? `, and ${r.rowsChanged - 1} later` : "") + ")"
      : "";
    return head + was + "." + (r.rowsChanged > 0 ? " The change is logged." : "");
  }
  const splitwiseNote = " On Splitwise, so the bank hasn't moved and you're owed less by "
    + "the full amount.";

  function openPot(pot: Pot) {
    const opening = openId !== pot.id;
    setOpenId(opening ? pot.id : null);
    if (opening) {
      setDraw("");
      setDrawDate(istDate(new Date().toISOString()));
      setPotSplit(false);
    }
  }

  async function load() {
    const [r, p, q] = await Promise.all([
      fetchRecurringRules(), fetchPendingCommitments(), fetchPots(),
    ]);
    setRules(r);
    setPending(p);
    setPots(q);
  }

  async function payPot(pot: Pot) {
    setBusy(true);
    setMsg(null);
    try {
      await logPotPayment(pot.id, Number(draw), drawDate, pot.splitwise_payable && potSplit);
      const left = num(pot.left_minor) - Math.round(Number(draw) * 100);
      setMsg({
        ok: true,
        text: (left >= 0
          ? `Logged. ${inrExact(left)} left in ${pot.name}.`
          : `Logged — that's ${inrExact(-left)} past the pot. If the ceiling is `
            + `genuinely wrong, change what's committed.`)
          + (pot.splitwise_payable && potSplit ? splitwiseNote : ""),
      });
      setOpenId(null);
      await load();
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }
  useEffect(() => { void load(); }, []);

  async function cancel(rule: RecurringRule) {
    setBusy(true);
    setMsg(null);
    try {
      await cancelRecurringRule(rule.id);
      setMsg({ ok: true, text: `Cancelled. ${rule.name} won't charge again.` });
      setOpenId(null);
      await load();
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  // Posting and saving are one call, differing only in whether a time is given. The
  // database does the log row, the new amount and the transaction in one transaction
  // [0036].
  async function postNow(p: PlannedCommitment) {
    if (!postTime || typedMinor === null || typedMinor <= 0) return;
    setBusy(true);
    setMsg(null);
    try {
      const occurredAt = `${istDate(new Date().toISOString())}T${postTime}:00+05:30`;
      const r = await changePlannedAmount({
        id: p.id, rupees: amount, postAt: occurredAt,
        following: following && amountChanged, onSplitwise: sw,
      });
      setMsg({ ok: true, text: changeMsg(r, true) + (sw ? splitwiseNote : "") });
      setOpenId(null);
      await load();
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function saveAmount(p: PlannedCommitment) {
    if (!amountChanged) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await changePlannedAmount({
        id: p.id, rupees: amount, following,
      });
      setMsg({ ok: true, text: changeMsg(r, false) });
      setOpenId(null);
      await load();
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function reschedule(p: PlannedCommitment) {
    if (!newDate || newDate === p.expected_on) return;
    setBusy(true);
    setMsg(null);
    try {
      await reschedulePendingCommitment(p.id, newDate);
      setMsg({ ok: true, text: `Moved to ${dmy(newDate)}.` });
      setOpenId(null);
      await load();
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function stopSeries(p: PlannedCommitment) {
    if (!p.series_id) return;
    setBusy(true);
    setMsg(null);
    try {
      const n = await stopPlannedSeries(p.series_id);
      setMsg({ ok: true, text: `Stopped. ${n === 1 ? "1 upcoming one" : `${n} upcoming ones`} removed.` });
      setOpenId(null);
      setStopping(null);
      await load();
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  async function remove(p: PlannedCommitment) {
    setBusy(true);
    setMsg(null);
    try {
      await deletePendingCommitment(p.id);
      setMsg({ ok: true, text: `Removed. ${p.name} is no longer expected.` });
      setOpenId(null);
      await load();
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Commitments" subtitle="Auto-pays post themselves; the rest you post" onClose={onClose}>

      {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}

      {pots !== null && pots.length > 0 && (
        <>
          <p className="label" style={{ marginTop: 20, marginBottom: 8 }}>Paid as you go</p>
          {pots.map((pot) => {
            const left = num(pot.left_minor);
            const over = num(pot.over_minor);
            const drawn = num(pot.drawn_minor);
            const drawNum = Number(draw);
            const drawOk = twoDecimals(draw) && Number.isFinite(drawNum) && drawNum > 0;
            return (
              <div className="prowitem" key={pot.id}>
                <ListRow
                  name={pot.name}
                  meta={`${inrExact(drawn)} of ${inrExact(num(pot.amount_minor))} paid`
                        + (pot.last_drawn_on ? ` · last ${dmy(pot.last_drawn_on)}` : "")}
                  value={over > 0 ? inrExact(over) + " over" : inrExact(left) + " left"}
                  open={openId === pot.id}
                  onClick={() => openPot(pot)} />
                {openId === pot.id && (
                  <>

                    <label className="label" htmlFor={`draw-${pot.id}`}>
                      {pot.splitwise_payable && potSplit ? "Your share, rupees" : "What you paid, rupees"}
                    </label>
                    <input id={`draw-${pot.id}`} className="input big num" type="text"
                           inputMode="decimal" value={draw} placeholder="0.00"
                           onChange={(e) => setDraw((e.target as HTMLInputElement).value)} />

                    {pot.splitwise_payable && (
                      <>
                        <p className="label" style={{ marginBottom: 8 }}>How was it paid?</p>
                        <div className="segmented" role="group" aria-label="How was it paid">
                          <button type="button" className={!potSplit ? "on" : ""}
                                  aria-pressed={!potSplit}
                                  onClick={() => setPotSplit(false)}>I paid</button>
                          <button type="button" className={potSplit ? "on" : ""}
                                  aria-pressed={potSplit}
                                  onClick={() => setPotSplit(true)}>On Splitwise</button>
                        </div>
                      </>
                    )}

                    <label className="label" htmlFor={`drawwhen-${pot.id}`}>When</label>
                    <input id={`drawwhen-${pot.id}`} className="input" type="date"
                           value={drawDate} max={istDate(new Date().toISOString())}
                           onChange={(e) => setDrawDate((e.target as HTMLInputElement).value)} />

                    {drawOk && drawNum * 100 > left && (
                      <p className="sub">
                        That's {inrExact(Math.round(drawNum * 100) - left)} more than is
                        left in the pot. It still logs — the money went out. It means
                        the pot was set too low.
                      </p>
                    )}

                    <Effects rows={potEffects(pot.splitwise_payable && potSplit)} />

                    <button type="button" className="btn" disabled={busy || !drawOk}
                            onClick={() => payPot(pot)}>
                      {busy ? "Saving…" : "Log this payment"}
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </>
      )}

      <p className="label" style={{ marginTop: 20, marginBottom: 8 }}>Recurring</p>
      {rules === null && <p className="sub">Loading…</p>}
      {rules?.length === 0 && <p className="sub">Nothing recurring.</p>}
      {rules?.map((r) => (
        <div className="prowitem" key={r.id}>
          <ListRow
            name={r.name}
            meta={`${CADENCE_LABEL[r.cadence] ?? r.cadence} · next ${dmy(r.next_due)}`
                  + (r.until ? ` · ends ${dmy(r.until)}` : "")}
            value={inrExact(num(r.amount_minor))}
            open={openId === r.id}
            onClick={() => setOpenId(openId === r.id ? null : r.id)} />
          {openId === r.id && (
            <>
              <p className="sub">
                Cancelling stops every occurrence from {dmy(r.next_due)}. What's posted
                stays.
              </p>
              <button type="button" className="btn quiet" disabled={busy}
                      onClick={() => cancel(r)}>
                {busy ? "Cancelling…" : "Cancel this"}
              </button>
            </>
          )}
        </div>
      ))}

      <p className="label" style={{ marginTop: 20, marginBottom: 8 }}>Scheduled, one-off</p>
      {pending === null && <p className="sub">Loading…</p>}
      {pending?.length === 0 && <p className="sub">Nothing scheduled.</p>}
      {pending?.map((p) => (
        <div className="prowitem" key={p.id}>
          <ListRow
            name={p.name}
            meta={`due ${dmy(p.expected_on)}` + repeats(p)}
            value={inrExact(num(p.amount_minor))}
            open={openId === p.id}
            onClick={() => openPending(p)} />
          {openId === p.id && (
            <>
              <label className="label" htmlFor={`amt-${p.id}`}>
                {sw ? "Your share, rupees" : "Amount, rupees"}
              </label>
              <input id={`amt-${p.id}`} className="input big num" type="text"
                     inputMode="decimal" value={amount}
                     onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />

              {p.splitwise_payable && (
                <>
                  <p className="label" style={{ marginTop: 16, marginBottom: 8 }}>
                    How was it paid?
                  </p>
                  <div className="segmented" role="group" aria-label="How was it paid">
                    <button type="button" className={!onSplitwise ? "on" : ""}
                            aria-pressed={!onSplitwise}
                            onClick={() => setOnSplitwise(false)}>I paid</button>
                    <button type="button" className={onSplitwise ? "on" : ""}
                            aria-pressed={onSplitwise}
                            onClick={() => setOnSplitwise(true)}>On Splitwise</button>
                  </div>
                </>
              )}

              {amountChanged && siblings.length > 0 && (
                <button type="button" className="toggle" aria-pressed={following}
                        onClick={() => setFollowing(!following)}>
                  <span className={"box" + (following ? " on" : "")} aria-hidden="true" />
                  <span>
                    Also change the later {siblings.length === 1 ? "one" : "ones"}:{" "}
                    {siblings.map((x) => `${x.name} (${dmy(x.expected_on)})`).join(", ")}
                  </span>
                </button>
              )}

              {(amountChanged || sw) && postMinor !== null && (
                <Effects rows={[
                  ...(amountChanged
                    ? [{ k: "Amount",
                         v: `${inrExact(num(p.amount_minor))} → ${inrExact(postMinor)}` }]
                    : []),
                  { k: "Bank balance",
                    v: sw ? "No change" : `Falls by ${inrExact(postMinor)} once posted` },
                  { k: "This week's spending", v: "No change" },
                  { k: "What you're owed",
                    v: sw ? `Falls by ${inrExact(postMinor)}` : "No change" },
                  ...(amountChanged ? [{ k: "Change log", v: "Recorded" }] : []),
                ]} />
              )}

              <label className="label" htmlFor={`pay-${p.id}`}>Post it now, at this time</label>
              <input id={`pay-${p.id}`} className="input" type="time" value={postTime}
                     onChange={(e) => setPostTime((e.target as HTMLInputElement).value)} />
              <button type="button" className="btn second"
                      disabled={busy || !postTime
                                || typedMinor === null || typedMinor <= 0}
                      onClick={() => postNow(p)}>
                {busy ? "Posting…"
                  : amountChanged && typedMinor !== null
                    ? `Post now at ${inrExact(typedMinor)}` : "Post now"}
              </button>
              {amountChanged && (
                <button type="button" className="btn second" disabled={busy}
                        onClick={() => saveAmount(p)}>
                  {busy ? "Saving…" : "Save the new amount only"}
                </button>
              )}

              <label className="label" htmlFor={`due-${p.id}`} style={{ marginTop: 16 }}>
                Or move the due date
              </label>
              <input id={`due-${p.id}`} className="input" type="date" value={newDate}
                     onChange={(e) => setNewDate((e.target as HTMLInputElement).value)} />
              <button type="button" className="btn second" disabled={busy || newDate === p.expected_on}
                      onClick={() => reschedule(p)}>
                {busy ? "Saving…" : "Save new date"}
              </button>

              <button type="button" className="btn quiet" disabled={busy}
                      onClick={() => remove(p)}
                      style={{ marginTop: 16 }}>
                {busy ? "Removing…" : p.planned_series?.active ? "Remove this one" : "Remove this"}
              </button>
              {/* A repeating item [0045]: stopping asks once, because it removes every
                  upcoming one in the series, not only this row. */}
              {p.series_id && p.planned_series?.active && (stopping === p.id ? (
                <>
                  <p className="sub">
                    No more {stemOf(p.name)} will be added, and the upcoming ones go.
                    Paid ones stay.
                  </p>
                  <button type="button" className="btn quiet" disabled={busy}
                          onClick={() => stopSeries(p)}>
                    {busy ? "Stopping…" : `Yes, stop ${stemOf(p.name)}`}
                  </button>
                </>
              ) : (
                <button type="button" className="btn quiet" disabled={busy}
                        onClick={() => setStopping(p.id)}>
                  Stop repeating
                </button>
              ))}
              {/* The three explanations these controls used to carry, as one line at
                  the foot instead of a paragraph above each button. Posting and
                  rescheduling both leave the money owed, so only removing needs
                  saying, and it needs saying once. */}
              <p className="sub">
                Posting and moving the date both leave it owed. Remove it only if it is
                genuinely not happening.
              </p>
            </>
          )}
        </div>
      ))}
    </Sheet>
  );
}

/* Adding one.
   ──────────────────────────────────────────────────────────────────────────
   Writes a planned_transactions row either way. Scheduled, it waits on the pending
   list in Commitments until you post it [0034]; "Post it now" writes the linked
   transaction immediately, at whatever instant is chosen.

   A one-off never reaches the usual week: the link column keeps it out of
   counts_spend [invariant 2], which is the whole point of logging it here rather
   than as an expense. A flight is a decision, not a heavy week, and averaging it
   into "usual" would inflate every week after it.                               */
export function AddCommitmentSheet({ onClose, onSaved }: {
  onClose: () => void; onSaved: () => void;
}) {
  const today = istDate(new Date().toISOString());
  const nowHHMM = new Date().toLocaleTimeString("en-GB",
    { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });

  const [name, setName] = useState("");
  const [category, setCategory] = useState("Subscriptions");
  const [amount, setAmount] = useState("");
  const [dueDate, setDueDate] = useState(today);
  const [postNow, setPostNow] = useState(true);
  /* Who the money actually left. A one-off can go on Splitwise -- a flight a friend
     booked, your share owed rather than paid -- and that is still committed, because
     what makes it committed is the link column [invariant 2]. Only meaningful for
     something already paid: a bill scheduled for next month has been paid by nobody
     yet, so the question has no answer and is not asked. */
  const [onSplitwise, setOnSplitwise] = useState(false);
  /* A one-off you covered in full, part of which was someone else's [18 Sep 2026].
     The sheet shipped with two answers -- I paid, or it went on Splitwise -- and the
     third is the commonest of the lot: a booking you put on your card for a group.
     Asked exactly the way Add Expense asks it, because it is the same question and
     one wording is one thing to learn. Only for "I paid": the Splitwise branch
     already takes your share as the amount. */
  const [split, setSplit] = useState(false);
  const [share, setShare] = useState("");
  const [time, setTime] = useState(nowHHMM);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const amountNum = Number(amount);
  const amountOk = twoDecimals(amount) && Number.isFinite(amountNum) && amountNum > 0;

  /* The split question only exists for a bill you paid now and paid in full. A row
     scheduled for later has been paid by nobody yet, and the Splitwise branch takes
     your share as the amount [see the copy below], so neither can carry one. */
  const splitting = postNow && !onSplitwise && split;
  const shareNum = Number(share);
  /* Above zero, not at or above it. A share of zero commits nothing, and a one-off
     that commits nothing is not a one-off -- it is fronting money for someone, which
     Add Expense already writes as a split with a share of zero and Settle up writes
     as "I paid them". Refusing it here beats letting `check (amount_minor > 0)` on
     planned_transactions refuse it, which would surface as a constraint violation
     rather than as a sentence. */
  const shareOk = !splitting
    || (twoDecimals(share) && Number.isFinite(shareNum)
        && shareNum > 0 && shareNum <= amountNum);
  const amountMinor = amountOk ? Math.round(amountNum * 100) : 0;
  const canSave = amountOk && shareOk && name.trim() !== "" && dueDate !== "" && !busy;

  /* What the save will change, in the same three rows as every other form. The rest
     of a split comes back as a settlement, so it raises what you are owed. */
  const effects = [
    { k: "Bank balance",
      v: postNow && !onSplitwise && amountOk ? `Falls by ${inrExact(amountMinor)}` : "No change" },
    { k: "This week's spending", v: "No change" },
    { k: "What you're owed",
      v: !amountOk ? "No change"
        : postNow && onSplitwise ? `Falls by ${inrExact(amountMinor)}`
        : splitting && shareOk ? `Rises by ${inrExact(amountMinor - Math.round(shareNum * 100))}`
        : "No change" },
  ];

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setMsg(null);
    try {
      const occurredAt = postNow ? `${dueDate}T${time}:00+05:30` : undefined;
      await addCommittedExpense({
        name: name.trim(), categoryName: category, amountMinor: Math.round(amountNum * 100),
        myShareMinor: splitting ? Math.round(shareNum * 100) : undefined,
        expectedOn: dueDate, postNow, occurredAt,
        affectsBalance: !(postNow && onSplitwise),
      });
      setMsg({
        ok: true,
        text: (postNow ? "Saved and posted." : "Saved. It's on the pending list until you post it.")
          + (postNow && onSplitwise
            ? " On Splitwise, so the bank hasn't moved and you're owed less by the"
              + " full amount."
            : "")
          + (splitting
            ? ` The bank falls by ${inrExact(Math.round(amountNum * 100))} and you're`
              + ` owed ${inrExact(Math.round((amountNum - shareNum) * 100))} more.`
            : ""),
      });
      onSaved();
      onClose();
    } catch (e2) {
      setMsg({ ok: false, text: e2 instanceof Error ? e2.message : String(e2) });
      setBusy(false);
    }
  }

  return (
    <Sheet title="One-off or bill" onClose={onClose}>
      <form onSubmit={submit}>
        <label className="label" htmlFor="cname">Name</label>
        <input id="cname" className="input" type="text" value={name} maxLength={100}
               placeholder="e.g. Domain renewal" autoFocus
               onChange={(e) => setName((e.target as HTMLInputElement).value)} />

        <p className="label" style={{ marginBottom: 8 }}>Category</p>
        <div className="chiprow wrap" role="group" aria-label="Category">
          {CATEGORIES.map((c) => (
            <button key={c} type="button"
                    className={"fchip cat" + (category === c ? " on" : "")}
                    aria-pressed={category === c} onClick={() => setCategory(c)}>
              <span className="catdot" style={{ background: catColor(c) }} />
              {c}
            </button>
          ))}
        </div>

        <label className="label" htmlFor="camt">Amount, rupees</label>
        <input id="camt" className="input big num" type="text" inputMode="decimal"
               value={amount} placeholder="0.00"
               onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />

        {/* The money questions sit together, directly under the amount they are
            about [21 Sep 2026]. They were below Due date, the Post it now toggle
            and Time -- five controls down, at y=740 in an 812px viewport, so on a
            phone the form appeared to end at "How was it paid?" and the share
            field was never found. Reported as "can't see the one-off split".

            That is this project's own recurring failure, the one the one-off
            button itself was lost to three times: a control is where it is looked
            for. Someone typing an amount that is partly someone else's looks for
            the share question next to the amount, not past the scheduling.

            Every gate still sits ABOVE what it gates -- Post it now, then how it
            was paid, then the split -- and Due date and Time stay adjacent below,
            because together they are the instant occurred_at is built from. */}
        <button type="button" className="toggle" aria-pressed={postNow}
                onClick={() => setPostNow(!postNow)}>
          <span className={"box" + (postNow ? " on" : "")} aria-hidden="true" />
          <span>Paid already</span>
        </button>

        {postNow && (
          <>
            <p className="label" style={{ marginBottom: 8 }}>How was it paid?</p>
            <div className="segmented" role="group" aria-label="How was it paid">
              <button type="button" className={!onSplitwise ? "on" : ""}
                      aria-pressed={!onSplitwise}
                      onClick={() => setOnSplitwise(false)}>I paid</button>
              <button type="button" className={onSplitwise ? "on" : ""}
                      aria-pressed={onSplitwise}
                      onClick={() => setOnSplitwise(true)}>On Splitwise</button>
            </div>

            {/* Only under "I paid". On Splitwise the amount already IS your share,
                so a second share field there would be two names for one figure. */}
            {!onSplitwise && (
              <>
                <button type="button" className="toggle" aria-pressed={split}
                        onClick={() => setSplit(!split)}>
                  <span className={"box" + (split ? " on" : "")} aria-hidden="true" />
                  <span>Split — part of this was someone else's</span>
                </button>
                {split && (
                  <>
                    <label className="label" htmlFor="cshare">My share, rupees</label>
                    <input id="cshare" className="input num" type="text"
                           inputMode="decimal" value={share} placeholder="0.00"
                           onChange={(e) => setShare((e.target as HTMLInputElement).value)} />
                    {share.trim() !== "" && !shareOk && (
                      <p className="foot err">
                        {shareNum > amountNum
                          ? "Your share cannot be more than the amount."
                          : "A share of nothing commits nothing — if none of this is "
                            + "yours, log it on Today as an expense with a zero share, "
                            + "or as Settle up → I paid them."}
                      </p>
                    )}
                  </>
                )}
              </>
            )}

            <label className="label" htmlFor="ctime">Time</label>
            <input id="ctime" className="input" type="time" value={time}
                   onChange={(e) => setTime((e.target as HTMLInputElement).value)} />
          </>
        )}

        <label className="label" htmlFor="cdue">
          {postNow ? "Date" : "Due date"}
        </label>
        <input id="cdue" className="input" type="date" value={dueDate}
               onChange={(e) => setDueDate((e.target as HTMLInputElement).value)} />

        <Effects rows={effects} />

        <button className="btn" disabled={!canSave}>{busy ? "Saving…" : "Save"}</button>
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}

/* How a repeating item repeats, for its row: " · every 28 days", " · monthly". */
function repeats(p: PlannedCommitment): string {
  const s = p.planned_series;
  if (!s?.active) return "";
  return s.month_end ? " · monthly" : ` · every ${s.step_days} days`;
}

/* The name without its month, as planned_stem() has it in the database [0036]. */
function stemOf(name: string): string {
  return name.replace(/\s+(jan(uary)?|feb(ruary)?|mar(ch)?|apr(il)?|may|june?|july?|aug(ust)?|sep(t(ember)?)?|oct(ober)?|nov(ember)?|dec(ember)?)\.?(\s+\d{2,4})?\s*$/i, "").trim();
}
