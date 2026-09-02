import { useEffect, useState, type FormEvent } from "react";
import { dmy, inrExact, istDate, num } from "./money";
import {
  addCommittedExpense, cancelRecurringRule, deletePendingCommitment,
  fetchPendingCommitments, fetchRecurringRules, postPendingCommitmentNow,
  previewCommittedChange, reschedulePendingCommitment,
  type PlannedCommitment, type RecurringRule,
} from "./api";
import { Icon, catColor } from "./Bits";
import Sheet from "./Sheet";

/* Commitments: what posts itself, and when.
   ──────────────────────────────────────────────────────────────────────────
   The Supabase table editor used to be the only way to add or cancel a
   recurring rule or a one-off planned commitment. Both sides of that are here
   now, and both move the baseline the same way scripts/change-committed.sql
   and change-goal-target.sql already do by hand -- see api.ts.

   Two lists, one add button. Cancelling a recurring rule and removing an
   unposted one-off are the same action underneath (stop a future debit, free
   what it would have cost), so they sit behind the same disclosure pattern
   TxnSheet already uses for "Correct this entry" -- one tap to reveal what it
   does, one more to do it, no separate preview step, because unlike typing an
   amount there is nothing here to preview: the number is already fixed. */

const CATEGORIES = ["Rent", "Dinner", "Subscriptions", "Rentals", "Food", "Commute",
                     "Travel", "Groceries", "Shopping", "Health", "Misc"];

const CADENCE_LABEL: Record<string, string> = {
  monthly: "Monthly", weekly: "Weekly", yearly: "Yearly",
};

export default function CommitmentsSheet({ onClose, onSaved, onAdd }: {
  onClose: () => void; onSaved: () => void; onAdd: () => void;
}) {
  const [rules, setRules] = useState<RecurringRule[] | null>(null);
  const [pending, setPending] = useState<PlannedCommitment[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // Only meaningful for the currently open pending row -- reset whenever a
  // different row (or none) is opened, in the same effect that opens it.
  const [newDate, setNewDate] = useState("");
  const [postTime, setPostTime] = useState("");

  function openPending(p: PlannedCommitment) {
    const opening = openId !== p.id;
    setOpenId(opening ? p.id : null);
    if (opening) {
      setNewDate(p.expected_on);
      setPostTime(new Date().toLocaleTimeString("en-GB",
        { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
    }
  }

  async function load() {
    const [r, p] = await Promise.all([fetchRecurringRules(), fetchPendingCommitments()]);
    setRules(r);
    setPending(p);
  }
  useEffect(() => { void load(); }, []);

  async function cancel(rule: RecurringRule) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await cancelRecurringRule(rule.id);
      setMsg({
        ok: true,
        text: r.occurrences === 0
          ? `Cancelled. Nothing left in the horizon to free — baseline unchanged.`
          : `Cancelled. ₹${(r.freedMinor / 100).toFixed(2)} freed across `
            + `${r.occurrences} occurrence(s) — weekly baseline `
            + `${inrExact(r.oldBaseline)} → ${inrExact(r.newBaseline)}.`,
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

  async function postNow(p: PlannedCommitment) {
    if (!postTime) return;
    setBusy(true);
    setMsg(null);
    try {
      const occurredAt = `${istDate(new Date().toISOString())}T${postTime}:00`;
      await postPendingCommitmentNow(p.id, occurredAt);
      setMsg({
        ok: true,
        text: `Posted. ₹${(num(p.amount_minor) / 100).toFixed(2)} left the account just now `
          + "— the allowance doesn't move, it was already set aside.",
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

  async function reschedule(p: PlannedCommitment) {
    if (!newDate || newDate === p.expected_on) return;
    setBusy(true);
    setMsg(null);
    try {
      const r = await reschedulePendingCommitment(p.id, newDate);
      setMsg({
        ok: true,
        text: r.oldBaseline === r.newBaseline
          ? `Moved to ${dmy(newDate)}. Still inside the horizon on both sides — baseline unchanged.`
          : `Moved to ${dmy(newDate)}. That crossed the horizon, so the weekly baseline `
            + `${inrExact(r.oldBaseline)} → ${inrExact(r.newBaseline)}.`,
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

  async function remove(p: PlannedCommitment) {
    setBusy(true);
    setMsg(null);
    try {
      const r = await deletePendingCommitment(p.id);
      setMsg({
        ok: true,
        text: r.oldBaseline === r.newBaseline
          ? "Removed. Past the horizon, so the baseline is unchanged."
          : `Removed. Weekly baseline ${inrExact(r.oldBaseline)} → ${inrExact(r.newBaseline)}.`,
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

  return (
    <Sheet title="Commitments" subtitle="What posts itself, and when" onClose={onClose}>
      <button type="button" className="btn second" onClick={onAdd}>
        Add committed expense
      </button>

      {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}

      <p className="label" style={{ marginTop: 20, marginBottom: 8 }}>Recurring</p>
      {rules === null && <p className="sub">Loading…</p>}
      {rules?.length === 0 && <p className="sub">Nothing recurring.</p>}
      {rules?.map((r) => (
        <div key={r.id}>
          <button type="button" className="disclose" aria-expanded={openId === r.id}
                  onClick={() => setOpenId(openId === r.id ? null : r.id)}>
            <span>{r.name} · {inrExact(num(r.amount_minor))}</span>
            <Icon name="down" />
          </button>
          {openId === r.id && (
            <>
              <p className="sub">
                {CADENCE_LABEL[r.cadence] ?? r.cadence}, next due {dmy(r.next_due)}
                {r.until && `, already set to stop after ${dmy(r.until)}`}.
                Cancelling stops every occurrence from {dmy(r.next_due)} on and frees
                what they would have cost into this week's allowance. What's already
                posted stays on the ledger.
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
        <div key={p.id}>
          <button type="button" className="disclose" aria-expanded={openId === p.id}
                  onClick={() => openPending(p)}>
            <span>{p.name} · {inrExact(num(p.amount_minor))}</span>
            <Icon name="down" />
          </button>
          {openId === p.id && (
            <>
              <p className="sub">Due {dmy(p.expected_on)}, not yet posted.</p>

              <label className="label" htmlFor={`pay-${p.id}`}>Post it now, at this time</label>
              <input id={`pay-${p.id}`} className="input" type="time" value={postTime}
                     onChange={(e) => setPostTime((e.target as HTMLInputElement).value)} />
              <p className="sub">
                Marks it paid and writes the transaction. The allowance doesn't move —
                this money was already set aside when it was scheduled.
              </p>
              <button type="button" className="btn second" disabled={busy || !postTime}
                      onClick={() => postNow(p)}>
                {busy ? "Posting…" : "Post now"}
              </button>

              <label className="label" htmlFor={`due-${p.id}`} style={{ marginTop: 16 }}>
                Or move the due date
              </label>
              <input id={`due-${p.id}`} className="input" type="date" value={newDate}
                     onChange={(e) => setNewDate((e.target as HTMLInputElement).value)} />
              <p className="sub">
                Still owed either way — only moving it past 19 Dec would free it, since
                that's past the horizon the baseline was worked out over.
              </p>
              <button type="button" className="btn second" disabled={busy || newDate === p.expected_on}
                      onClick={() => reschedule(p)}>
                {busy ? "Saving…" : "Save new date"}
              </button>

              <p className="sub" style={{ marginTop: 16 }}>
                Removing it before it posts frees the full amount into this week's
                allowance — use this only if it's genuinely cancelled, not just delayed.
              </p>
              <button type="button" className="btn quiet" disabled={busy}
                      onClick={() => remove(p)}>
                {busy ? "Removing…" : "Remove this"}
              </button>
            </>
          )}
        </div>
      ))}
    </Sheet>
  );
}

/* Adding one.
   ──────────────────────────────────────────────────────────────────────────
   Writes a planned_transactions row either way -- scheduled just sits there
   until the daily poster reaches its date, same as the flight and the dinner
   plan already work. "Post it now" additionally writes the linked transaction
   immediately, at whatever instant is chosen, which is the actual "control
   the exact time" case: the poster only ever fires at 09:00 IST, so a
   different exact timestamp only means something for something logged by
   hand right now rather than scheduled.

   The baseline preview here is the one place in the app that shows a number
   before committing to it rather than after -- everywhere else (Correct this
   entry, Cancel above) the change is already fixed the moment you decide to
   act. An amount being typed is not fixed yet, so seeing where the baseline
   is headed is part of deciding the amount, not a report on it afterward.    */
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
  const [time, setTime] = useState(nowHHMM);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [preview, setPreview] = useState<
    { oldBaseline: number; newBaseline: number; withinHorizon: boolean } | null
  >(null);

  const amountNum = Number(amount);
  const amountOk = amount.trim() !== "" && Number.isFinite(amountNum) && amountNum > 0;
  const canSave = amountOk && name.trim() !== "" && dueDate !== "" && !busy;

  useEffect(() => {
    if (!amountOk) {
      setPreview(null);
      return;
    }
    let live = true;
    // Best-effort. A failure here just leaves the preview blank -- the actual
    // save still runs the same computation and surfaces any real error there.
    void previewCommittedChange(Math.round(amountNum * 100), dueDate)
      .then((p) => { if (live) setPreview(p); })
      .catch(() => { if (live) setPreview(null); });
    return () => { live = false; };
  }, [amountOk, amountNum, dueDate]);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!canSave) return;
    setBusy(true);
    setMsg(null);
    try {
      const occurredAt = postNow ? `${dueDate}T${time}:00` : undefined;
      const r = await addCommittedExpense({
        name: name.trim(), categoryName: category, amountMinor: Math.round(amountNum * 100),
        expectedOn: dueDate, postNow, occurredAt,
      });
      setMsg({
        ok: true,
        text: r.withinHorizon
          ? `Saved. Weekly baseline ${inrExact(r.oldBaseline)} → ${inrExact(r.newBaseline)}.`
          : "Saved. Past the horizon, so the baseline is unchanged.",
      });
      onSaved();
      onClose();
    } catch (e2) {
      setMsg({ ok: false, text: e2 instanceof Error ? e2.message : String(e2) });
      setBusy(false);
    }
  }

  return (
    <Sheet title="Add committed expense"
           subtitle="Posts on its own schedule, never counted against the allowance"
           onClose={onClose}>
      <form onSubmit={submit}>
        <label className="label" htmlFor="cname">Name</label>
        <input id="cname" className="input" type="text" value={name} maxLength={100}
               placeholder="e.g. Domain renewal" autoFocus
               onChange={(e) => setName((e.target as HTMLInputElement).value)} />

        <p className="label" style={{ marginBottom: 8 }}>Category</p>
        <div className="chiprow" role="group" aria-label="Category"
             onTouchStart={(e) => e.stopPropagation()}
             onTouchMove={(e) => e.stopPropagation()}
             onTouchEnd={(e) => e.stopPropagation()}>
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

        <label className="label" htmlFor="cdue">Due date</label>
        <input id="cdue" className="input" type="date" value={dueDate}
               onChange={(e) => setDueDate((e.target as HTMLInputElement).value)} />

        <button type="button" className="toggle" aria-pressed={postNow}
                onClick={() => setPostNow(!postNow)}>
          <span className={"box" + (postNow ? " on" : "")} aria-hidden="true" />
          <span>Post it now, at an exact time — otherwise it waits for its due date</span>
        </button>

        {postNow && (
          <>
            <label className="label" htmlFor="ctime">Time</label>
            <input id="ctime" className="input" type="time" value={time}
                   onChange={(e) => setTime((e.target as HTMLInputElement).value)} />
          </>
        )}

        {preview && amountOk && (
          <div className="srow">
            <span className="k">Weekly baseline</span>
            <span className="v num">
              {preview.withinHorizon
                ? `${inrExact(preview.oldBaseline)} → ${inrExact(preview.newBaseline)}`
                : "No change — past the horizon"}
            </span>
          </div>
        )}
        <p className="why">
          Committed spend never touches the allowance directly [invariant 4] — it
          already left the pool the baseline was derived from. Adding one here
          shrinks that pool for real, so the baseline moves with it the same way
          it would if you ran the correction by hand.
        </p>

        <button className="btn" disabled={!canSave}>{busy ? "Saving…" : "Save"}</button>
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}
