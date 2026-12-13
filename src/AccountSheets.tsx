import { useState, type FormEvent } from "react";
import { dmy, inrExact, istDate, num, rupeesToPaise } from "./money";
import { saveReconciliation, saveSplitwise, savingsMoneyIn,
         startFreshForecast, transferToSavings, type Reconciliation }
  from "./api";
import { Effects } from "./Bits";
import Sheet from "./Sheet";

/* The sheets behind the wallet's cards, and the one question on Insights.
   ──────────────────────────────────────────────────────────────────────────
   These were the Position block's. The figures themselves moved into the wallet
   [0043], where nothing shows until it is asked for; what each card opens is here.

   The checks are still checks. A bank reading never moves the balance -- the delta is
   the size of what escapes the ledger [0018] -- and a Splitwise reading anchors the
   derivation without replacing it [0032].                                       */

/* Checking a bank account, either one.
   ──────────────────────────────────────────────────────────────────────────
   Prefilled with the DERIVED balance: agreeing is the common case and should be one
   tap, and the number being agreed with is the one being tested. Nothing here moves
   the balance. Under ~100.00 a month of difference means the ledger can be trusted;
   2,000.00 means something structural is leaking.

   No explanatory text [16 Oct 2026]. What it used to say: log anything outstanding
   BEFORE saving, because the delta is measured against the ledger as it stands at
   this instant and a late entry gets written down as leakage when it was only
   lateness. */
export function BankSheet({ accountId, name, derived, rec, onClose, onSaved }: {
  accountId: string; name: string; derived: number; rec: Reconciliation | null;
  onClose: () => void; onSaved: () => void;
}) {
  const [value, setValue] = useState((derived / 100).toFixed(2));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const checkedAt = rec?.checked_at ?? null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    // Number("") is 0, so an empty field used to save a bank balance of nothing. A
    // negative balance (overdraft) is allowed; a third decimal is refused, not rounded.
    const n = Number(value);
    if (!/^\s*-?(\d+(\.\d{0,2})?|\.\d{1,2})\s*$/.test(value) || !Number.isFinite(n)) {
      setMsg({ ok: false, text: "That isn't a number. Use digits and at most two decimals." });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const delta = await saveReconciliation(accountId, n);
      setMsg({
        ok: true,
        // The delta is the whole product of the exercise, so it is said out loud.
        text: delta === 0
          ? "Saved. It agrees."
          : `Saved. ${inrExact(Math.abs(delta))} ${delta > 0 ? "more" : "less"} than logged.`,
      });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title={name} subtitle={checkedAt ? `Last checked ${dmy(checkedAt)}` : "Never checked"}
           onClose={onClose}>
      <div className="panel" style={{ marginTop: 14 }}>
        <div className="row"><span className="rmain"><span className="k">Droplet has</span></span>
          <span className="v num">{inrExact(derived)}</span></div>
        {checkedAt && (
          <>
            <div className="row"><span className="rmain"><span className="k">You read then</span></span>
              <span className="v num">{inrExact(num(rec!.checked_actual_minor))}</span></div>
            <div className="row"><span className="rmain"><span className="k">Unaccounted for then</span></span>
              <span className="v num">
                {num(rec!.checked_delta_minor) === 0 ? "Nothing"
                  : `${inrExact(Math.abs(num(rec!.checked_delta_minor)))} `
                    + (num(rec!.checked_delta_minor) > 0 ? "more" : "less")}
              </span></div>
          </>
        )}
      </div>
      <form onSubmit={submit}>
        <label className="label" htmlFor="bank">What the bank says, rupees</label>
        <input id="bank" className="input big num" type="text" inputMode="decimal"
               value={value} onChange={(e) => setValue((e.target as HTMLInputElement).value)} />
        <button className="btn" style={{ marginTop: 18 }} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}

/* The Splitwise reading. Prefilled with what Droplet worked out, so confirming a
   correct estimate is one tap. The one-line warning is the only text kept
   [16 Oct 2026]: saving a figure below the derivation is the move that silently
   loses information, absorbing every shared row logged since the last reading into
   the anchor as though Splitwise had always known about it. */
export function SplitwiseSheet({ current, asOf, expected, onClose, onSaved }: {
  current: number; asOf: string | null; expected: number | null;
  onClose: () => void; onSaved: () => void;
}) {
  const [value, setValue] = useState(((expected ?? current) / 100).toFixed(2));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!Number.isFinite(Number(value))) {
      setMsg({ ok: false, text: "That isn't a number. Use digits, a minus sign if you owe, and at most two decimals." });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const savedFor = await saveSplitwise(value.trim());
      setMsg({ ok: true, text: `Saved for ${dmy(savedFor)}` });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  const derived = expected ?? current;
  const typedMinor = Math.round(Number(value) * 100);
  const gap = Number.isFinite(typedMinor) ? typedMinor - derived : 0;

  return (
    <Sheet title="Splitwise" subtitle={asOf ? `Last checked ${dmy(asOf)}` : "Never checked"}
           onClose={onClose}>
      <form onSubmit={submit}>
        <label className="label" htmlFor="sw">Net position, rupees</label>
        <input id="sw" className="input big num" type="text" inputMode="decimal"
               value={value} onChange={(e) => setValue((e.target as HTMLInputElement).value)} />
        {gap !== 0 && (
          <p className="notice warn" role="status">
            Droplet has <span className="num">{inrExact(derived)}</span>. You're
            entering <span className="num">{inrExact(Math.abs(gap))}</span>{" "}
            {gap < 0 ? "less" : "more"}.
          </p>
        )}
        <button className="btn" style={{ marginTop: 18 }} disabled={busy}>
          {busy ? "Saving…" : "Save"}
        </button>
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}

/* Money into savings.
   ──────────────────────────────────────────────────────────────────────────
   Two doors, both on the Savings card. "Move money to savings" is the common one: a
   fixed sum from the bank, both legs written together so the bank never falls without Savings
   rising [0043]. "Other money in" is the rare one -- interest, a gift straight into
   that account -- and never counts as spending.

   The rupees go to the database as typed and are parsed there [invariant 1]. A date
   today means now; an earlier date means midday IST that day, with the offset
   written out, because a naive string would be read in the database's UTC. */
function atFor(date: string, today: string): string | undefined {
  return date === today ? undefined : `${date}T12:00:00+05:30`;
}

export function MoveToSavingsSheet({ onClose, onSaved }: {
  onClose: () => void; onSaved: () => void;
}) {
  const today = istDate(new Date().toISOString());
  const [amount, setAmount] = useState("");
  const [date, setDate] = useState(today);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const minor = rupeesToPaise(amount);
  const ok = minor !== null && minor > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ok) return;
    setBusy(true);
    setMsg(null);
    try {
      await transferToSavings(amount, atFor(date, today));
      onSaved();
      onClose();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
      setBusy(false);
    }
  }

  return (
    <Sheet title="Move money to savings" onClose={onClose}>
      <form onSubmit={submit}>
        <label className="label" htmlFor="mv-amt">Amount, rupees</label>
        <input id="mv-amt" className="input big num" type="text" inputMode="decimal"
               value={amount} placeholder="0.00" autoFocus
               onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />
        <label className="label" htmlFor="mv-date">When</label>
        <input id="mv-date" className="input" type="date" value={date} max={today}
               onChange={(e) => setDate((e.target as HTMLInputElement).value)} />
        <Effects rows={[
          { k: "Bank", v: ok ? `Falls by ${inrExact(minor!)}` : "Falls" },
          { k: "Savings", v: ok ? `Rises by ${inrExact(minor!)}` : "Rises" },
          { k: "This week's spending", v: "No change" },
        ]} />
        <button className="btn water" style={{ marginTop: 18 }} disabled={!ok || busy}>
          {busy ? "Moving…" : "Move it"}
        </button>
        {amount.trim() !== "" && !ok && (
          <p className="foot err">Digits, and at most two after the point.</p>
        )}
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}

export function SavingsMoneyInSheet({ onClose, onSaved }: {
  onClose: () => void; onSaved: () => void;
}) {
  const today = istDate(new Date().toISOString());
  const [amount, setAmount] = useState("");
  const [note, setNote] = useState("");
  const [date, setDate] = useState(today);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const minor = rupeesToPaise(amount);
  const ok = minor !== null && minor > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ok) return;
    setBusy(true);
    setMsg(null);
    try {
      await savingsMoneyIn(amount, note.trim() || null, atFor(date, today));
      onSaved();
      onClose();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
      setBusy(false);
    }
  }

  return (
    <Sheet title="Other money in" onClose={onClose}>
      <form onSubmit={submit}>
        <label className="label" htmlFor="si-amt">Amount, rupees</label>
        <input id="si-amt" className="input big num" type="text" inputMode="decimal"
               value={amount} placeholder="0.00" autoFocus
               onChange={(e) => setAmount((e.target as HTMLInputElement).value)} />
        <label className="label" htmlFor="si-note">What it was</label>
        <input id="si-note" className="input" type="text" value={note} maxLength={100}
               placeholder="Interest, a gift…"
               onChange={(e) => setNote((e.target as HTMLInputElement).value)} />
        <label className="label" htmlFor="si-date">When</label>
        <input id="si-date" className="input" type="date" value={date} max={today}
               onChange={(e) => setDate((e.target as HTMLInputElement).value)} />
        <Effects rows={[
          { k: "Savings", v: ok ? `Rises by ${inrExact(minor!)}` : "Rises" },
          { k: "Bank", v: "No change" },
          { k: "This week's spending", v: "No change" },
        ]} />
        <button className="btn water" style={{ marginTop: 18 }} disabled={!ok || busy}>
          {busy ? "Saving…" : "Add it"}
        </button>
        {amount.trim() !== "" && !ok && (
          <p className="foot err">Digits, and at most two after the point.</p>
        )}
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}

/* Starting the usual week fresh.
   ──────────────────────────────────────────────────────────────────────────
   For a move to a new city, where the old weeks stop describing the new
   life. Even at 70% they take about five weeks to fade; this drops them at once. The
   figure as it stands now is carried until one full week has been lived, so the week
   of the move still has a usual figure to measure against [0043]. */
export function StartFreshSheet({ weekly, onClose, onSaved }: {
  weekly: number | null; onClose: () => void; onSaved: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function go() {
    setBusy(true);
    setMsg(null);
    try {
      const carried = await startFreshForecast();
      setMsg({ ok: true, text: `Done. Your usual week stays ${inrExact(carried)} until a full new week is in.` });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Start your usual week fresh" onClose={onClose}>
      <p className="foot" style={{ marginTop: 6 }}>
        Counts only weeks from this Monday. Can't be undone.
      </p>
      {!msg?.ok && (
        <button type="button" className="btn hero" style={{ marginTop: 18 }}
                disabled={busy || weekly === null} onClick={go}>
          {busy ? "Starting…" : "Start fresh from this Monday"}
        </button>
      )}
      {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
    </Sheet>
  );
}

