import { useEffect, useState } from "react";
import { dmy, inrExact, istDate, num } from "./money";
import { fetchIncomeRules, logIncomeReceived, logTransaction, type IncomeRule } from "./api";
import { Effects, ListRow, type Effect } from "./Bits";
import Sheet from "./Sheet";

/* Income: the mirror of Commitments.
   ──────────────────────────────────────────────────────────────────────────
   Committed spend links itself to prove it's accounted for; income never
   could, because the only write path for it -- Credits -> "Money in" -- logs
   under Misc and never sets recurring_rule_id. So a stipend could sit
   "received" in your bank and "still to arrive" in the projection at the same
   time forever [income-link-fix].

   One list, one action: each recurring income rule shows its next
   unreceived occurrence, and logging it writes a credit linked to that rule
   the same way a committed expense links to its plan. Unlike a commitment,
   this never touches the baseline -- the pool already assumed this money
   would land; arriving just moves it from "remaining" to "cash". */

export default function IncomeSheet({ onClose, onSaved }: {
  onClose: () => void; onSaved: () => void;
}) {
  const [rules, setRules] = useState<IncomeRule[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState("");
  const [time, setTime] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  // Money arriving that no rule predicted. Its own state, because the rules above
  // prefill theirs from the occurrence they are logging and this has nothing to
  // prefill from.
  const [openMoney, setOpenMoney] = useState(false);
  const [mAmount, setMAmount] = useState("");
  const [mNote, setMNote] = useState("");
  const [mDate, setMDate] = useState(istDate(new Date().toISOString()));

  async function load() {
    setRules(await fetchIncomeRules());
  }
  useEffect(() => { void load(); }, []);

  function open(r: IncomeRule) {
    const opening = openId !== r.id;
    setOpenId(opening ? r.id : null);
    if (opening) {
      setAmount((num(r.amount_minor) / 100).toFixed(2));
      // The occurrence being logged, when it is already due: logging September's
      // stipend on 1 Oct should not date it 1 Oct. One not yet due is logged as
      // arriving today, which is the only way it can already have arrived.
      const today = istDate(new Date().toISOString());
      const clock = new Date().toLocaleTimeString("en-GB",
        { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
      const due = r.nextUnreceivedOn && r.nextUnreceivedOn <= today ? r.nextUnreceivedOn : today;
      // The usual arrival time [0035] -- but never later than now on the day itself:
      // a row stamped in the future is dropped from the balance until it passes.
      const usual = r.expected_time?.slice(0, 5);
      setDate(due);
      setTime(usual && !(due === today && clock < usual) ? usual : clock);
    }
  }

  async function logReceived(r: IncomeRule) {
    const amountNum = Number(amount);
    if (!Number.isFinite(amountNum) || amountNum <= 0 || !date || !time) return;
    setBusy(true);
    setMsg(null);
    try {
      await logIncomeReceived({
        ruleId: r.id, amountMinor: Math.round(amountNum * 100),
        occurredAt: `${date}T${time}:00+05:30`,
      });
      setMsg({
        ok: true,
        text: `Logged. ₹${amountNum.toFixed(2)} added to the bank — the allowance `
          + "doesn't move, income never touches it.",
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

  async function logMoneyIn() {
    const n = Number(mAmount);
    if (!Number.isFinite(n) || n <= 0) return;
    setBusy(true);
    setMsg(null);
    try {
      // A plain credit: the bank rises and nothing else moves. settles_split stays
      // false, which is the whole difference between this and a settlement -- take
      // every credit as somebody squaring a debt and a stipend knocks its own value
      // off what you are owed [0015]. Through /ingest like every other logged row.
      await logTransaction({
        amount: n,
        category: "Misc",
        direction: "credit",
        my_share: 0,
        note: mNote.trim() || "Money in",
        occurred_at: mDate === istDate(new Date().toISOString())
          ? undefined : `${mDate}T12:00:00`,
      });
      setMsg({ ok: true, text: `Logged. ₹${n.toFixed(2)} added to the bank.` });
      setOpenMoney(false);
      setMAmount("");
      setMNote("");
      onSaved();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Income" subtitle="What's expected, and what's arrived" onClose={onClose}>
      {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}

      {rules === null && <p className="sub">Loading…</p>}
      {rules?.length === 0 && <p className="sub">Nothing recurring.</p>}
      {rules?.map((r) => (
        <div className="prowitem" key={r.id}>
          {/* Everything that used to need a tap is on the row: what it pays, when the
              next unreceived one is due, and how much of it is still to come. Opening
              it is for logging one, which is the only thing this sheet does. */}
          <ListRow
            name={r.name}
            meta={r.nextUnreceivedOn
              ? `next ${dmy(r.nextUnreceivedOn)} · ${r.remainingCount} still to come`
              : "everything in the horizon is logged"}
            value={inrExact(num(r.amount_minor))}
            open={openId === r.id}
            onClick={() => open(r)} />
          {openId === r.id && (
            <>
              {r.nextUnreceivedOn ? (
                <p className="sub">
                  {inrExact(r.remainingMinor)} still counted as "to arrive" until logged.
                </p>
              ) : (
                <p className="sub">Everything in the horizon is already logged.</p>
              )}

              {r.nextUnreceivedOn && (
                <>
                  <label className="label" htmlFor={`inc-amt-${r.id}`}>Amount, rupees</label>
                  <input id={`inc-amt-${r.id}`} className="input big num" type="text"
                         inputMode="decimal" value={amount}
                         onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />

                  <label className="label" htmlFor={`inc-date-${r.id}`}>Date it landed</label>
                  <input id={`inc-date-${r.id}`} className="input" type="date" value={date}
                         onChange={(e) => setDate((e.target as HTMLInputElement).value)} />

                  <label className="label" htmlFor={`inc-time-${r.id}`}>Time</label>
                  <input id={`inc-time-${r.id}`} className="input" type="time" value={time}
                         onChange={(e) => setTime((e.target as HTMLInputElement).value)} />

                  <button type="button" className="btn second" disabled={busy}
                          onClick={() => logReceived(r)}>
                    {busy ? "Logging…" : "Log as received"}
                  </button>
                </>
              )}
            </>
          )}
        </div>
      ))}

      {/* Under the rules, not beside them [17 Sep 2026]. It lived in Settle up, where
          nothing about it is being settled -- a gift and a reimbursement are income,
          and income belongs on the screen called What's coming in. The rules above are
          money you already expected; this is the same question with no rule behind it. */}
      <div className="prowitem">
        <ListRow
          name="Money in"
          meta="a gift, a reimbursement, anything no rule predicted"
          open={openMoney}
          onClick={() => setOpenMoney(!openMoney)} />
        {openMoney && (
          <>
            <label className="label" htmlFor="mi-amt">Amount, rupees</label>
            <input id="mi-amt" className="input big num" type="text" inputMode="decimal"
                   value={mAmount} placeholder="0.00"
                   onChange={(e) => setMAmount((e.target as HTMLInputElement).value)} />

            <label className="label" htmlFor="mi-note">Note</label>
            <input id="mi-note" className="input" type="text" value={mNote} maxLength={200}
                   placeholder="Optional"
                   onChange={(e) => setMNote((e.target as HTMLInputElement).value)} />

            <label className="label" htmlFor="mi-when">When</label>
            <input id="mi-when" className="input" type="date" value={mDate}
                   max={istDate(new Date().toISOString())}
                   onChange={(e) => setMDate((e.target as HTMLInputElement).value)} />

            <Effects rows={MONEY_EFFECTS} />

            <button type="button" className="btn second" disabled={busy || !mAmount.trim()}
                    onClick={() => void logMoneyIn()}>
              {busy ? "Logging…" : "Log money in"}
            </button>
          </>
        )}
      </div>
    </Sheet>
  );
}

// The one case where the position must NOT move [0015]: a stipend by hand, a gift, a
// reimbursement for something that was never split.
const MONEY_EFFECTS: Effect[] = [
  { k: "Bank balance", v: "Rises" },
  { k: "This week's allowance", v: "No change" },
  { k: "What you're owed", v: "No change" },
];
