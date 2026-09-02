import { useEffect, useState } from "react";
import { dmy, inrExact, istDate, num } from "./money";
import { fetchIncomeRules, logIncomeReceived, type IncomeRule } from "./api";
import { Icon } from "./Bits";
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

  async function load() {
    setRules(await fetchIncomeRules());
  }
  useEffect(() => { void load(); }, []);

  function open(r: IncomeRule) {
    const opening = openId !== r.id;
    setOpenId(opening ? r.id : null);
    if (opening) {
      setAmount((num(r.amount_minor) / 100).toFixed(2));
      setDate(istDate(new Date().toISOString()));
      setTime(new Date().toLocaleTimeString("en-GB",
        { timeZone: "Asia/Kolkata", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }));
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
        occurredAt: `${date}T${time}:00`,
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

  return (
    <Sheet title="Income" subtitle="What's expected, and what's arrived" onClose={onClose}>
      {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}

      {rules === null && <p className="sub">Loading…</p>}
      {rules?.length === 0 && <p className="sub">Nothing recurring.</p>}
      {rules?.map((r) => (
        <div key={r.id}>
          <button type="button" className="disclose" aria-expanded={openId === r.id}
                  onClick={() => open(r)}>
            <span>{r.name} · {inrExact(num(r.amount_minor))}</span>
            <Icon name="down" />
          </button>
          {openId === r.id && (
            <>
              {r.nextUnreceivedOn ? (
                <p className="sub">
                  Next unreceived: {dmy(r.nextUnreceivedOn)}. {r.remainingCount} occurrence(s),
                  ₹{(r.remainingMinor / 100).toFixed(2)} total, still showing as "still to arrive"
                  until logged here.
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
    </Sheet>
  );
}
