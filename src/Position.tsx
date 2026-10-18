import { useEffect, useState, type FormEvent } from "react";
import { dmy, endOfMonth, inrExact, istDate, num } from "./money";
import { fetchBalanceOn, saveReconciliation, saveSplitwise, type Forecast,
         type GoalProjection, type GoalState, type NetWorth, type Reconciliation,
         type SplitwisePosition } from "./api";
import { Card, Icon, SectionHead } from "./Bits";
import Sheet from "./Sheet";

/* Where you stand, and the two checks on it.
   ──────────────────────────────────────────────────────────────────────────
   This was the Plan tab. It is two blocks now -- the position and the numbers
   behind the allowance -- and it renders at the foot of Insights rather than in
   a tab of its own [16 Sep 2026]. Nothing here is periodic and nothing here is
   a list, so a whole tab was more room than two cards needed; the slot went to
   the ledger, which is a destination.

   Commitments and what's coming in left for Today, where the other things you
   actually do already live. Those are actions; these are readings.

   Net worth is the measured figure and the derivations beside it are checks on
   it, never inputs: v_net_worth reads the confirmed Splitwise snapshot and the
   derived bank balance, and neither check may feed the thing it checks [0013,
   0018]. A gap is the product, not a fault to be corrected away.              */
export default function Position({ g, nw, sw, rec, proj, onSaved }: {
  g: GoalState;
  nw: NetWorth | null;
  sw: SplitwisePosition | null;
  rec: Reconciliation | null;
  proj: GoalProjection | null;
  onSaved: () => void;
}) {
  const [sheet, setSheet] = useState<null | "splitwise" | "bank" | "forecast">(null);

  const cash = nw ? num(nw.cash_minor) : 0;
  const assets = nw ? num(nw.assets_minor) : 0;
  const net = nw ? num(nw.net_worth_minor) : 0;

  /* What a READING disagreed by, and nothing else [0032].
     ────────────────────────────────────────────────────────────────────────
     This used to be `gap_minor`, which is that plus everything logged since --
     so the card asked you to confirm a figure Droplet had worked out itself
     every time a shared bill was entered, and showed the stale reading in the
     meantime. The position is now the derived one, the same way the bank
     balance always has been, and `assets_minor` carries it [0032].

     What is left here is the only disagreement a view can actually detect: a
     number you typed that did not match what Droplet derived at that instant.
     It does not grow as rows are logged, so it stays quiet until it means
     something. */
  const unexplained = sw ? num(sw.unexplained_minor) : 0;

  // The bank's counterpart, and the mirror image of it: here the DERIVED figure is
  // the one on the screen and the confirmed reading is the check. Nothing about a
  // reconciliation moves the balance -- delta_minor is the size of what leaks past
  // the ledger, and a leak that patches itself cannot be measured.
  const everChecked = rec !== null && rec.checked_at !== null;
  const leak = everChecked ? num(rec!.checked_delta_minor) : 0;

  // Completed days only [0010]. On day one the view returns null and the row shows
  // a dash rather than inventing a rate out of a few hours.
  const avgDaily = proj && proj.avg_daily_spend_minor !== null
    ? num(proj.avg_daily_spend_minor) : null;

  // Positive is overspent. Plain ink for nil -- "no drift" is not an achievement.
  const drift = num(g.cumulative_drift_minor);

  return (
    <>
      <SectionHead title="Position" />
      <Card>
        <div className="positiontotal">
          <p className="bigfig num">{inrExact(net)}</p>
          <p className="biglabel">Net worth</p>
        </div>
        <div className="prows">
          <button type="button" className="prow" onClick={() => setSheet("bank")}>
            <span>
              Bank
              {everChecked && <em className="chip date">Checked {dmy(rec!.checked_at!)}</em>}
            </span>
            <span className="trail">
              <span className="v num">{inrExact(cash)}</span>
              <span className="go"><Icon name="right" /></span>
            </span>
          </button>
          <button type="button" className="prow" onClick={() => setSheet("splitwise")}>
            <span>
              Splitwise
              {/* The date of the last READING, beside a figure that is no longer
                  that reading [0032]. That is the point of showing it: it says how
                  old the measurement behind the derivation is. */}
              {nw?.assets_as_of && <em className="chip date">Checked {dmy(nw.assets_as_of)}</em>}
            </span>
            <span className="trail">
              {/* Green: this is money coming back to you, not money you hold. A
                  negative position is money you owe, so the hue follows the sign
                  rather than the row. */}
              <span className={"v num" + (assets < 0 ? " out" : assets > 0 ? " in" : "")}>
                {inrExact(assets)}
              </span>
              <span className="go"><Icon name="right" /></span>
            </span>
          </button>
          {/* Drift sits with the position [17 Sep 2026] and "The numbers behind it"
              is gone with it. That card held two figures: this one, and the week's
              allowance -- which the dial on Today already answers, in the place you
              look when the question is what you can spend. One figure is not a card,
              and a figure repeated on two screens is one screen too many.

              A div, not a button: every other row here opens something and this one
              has nothing to open. */}
          <div className="prow">
            <span>Cumulative drift</span>
            <span className="trail">
              {/* Drift carries a direction too, and it is the one figure here whose
                  sign is easy to misread: POSITIVE means overspent, so it is money
                  already gone. Negative is a quiet week you have not spent yet, which
                  raises every later allowance [invariant 8]. */}
              <span className={"v num" + (drift > 0 ? " out" : drift < 0 ? " in" : "")}>
                {drift === 0 ? "nil" : inrExact(drift)}
              </span>
            </span>
          </div>
          {/* Rate, beside the two stocks and the drift. It belongs here rather than
              on Today: Today answers what is left, this column answers where you
              stand, and a daily rate is a reading like the others. */}
          <div className="prow">
            <span>Average daily spend</span>
            <span className="trail">
              {/* Plain ink, deliberately. There is no budget for this figure to be
                  over or under, so a hue would assert a verdict it cannot support. */}
              <span className="v num">
                {avgDaily === null ? "—" : inrExact(avgDaily)}
              </span>
            </span>
          </div>
        </div>
        {unexplained !== 0 && (
          <p className="notice warn">
            Splitwise reading was{" "}
            <span className="num">{inrExact(Math.abs(unexplained))}</span>{" "}
            {unexplained > 0 ? "below" : "above"} Droplet's.
          </p>
        )}
        {!everChecked ? (
          <p className="notice warn">Bank never checked.</p>
        ) : leak !== 0 ? (
          <p className="notice warn">
            Bank held <span className="num">{inrExact(Math.abs(leak))}</span>{" "}
            {leak > 0 ? "more" : "less"} than logged.
          </p>
        ) : null}
      </Card>

      {/* Measured figures above, a question below. This is the only thing on the
          screen that is a guess, and it reads as one by being an action rather than a
          row in the column of readings. */}
      <button type="button" className="btn second" onClick={() => setSheet("forecast")}>
        What will I have on…
      </button>

      {sheet === "bank" && (
        <BankSheet derived={cash} rec={rec}
                   onClose={() => setSheet(null)} onSaved={onSaved} />
      )}

      {sheet === "splitwise" && (
        <SplitwiseSheet current={assets} asOf={nw?.assets_as_of ?? null}
                        expected={sw ? num(sw.expected_minor) : null}
                        onClose={() => setSheet(null)} onSaved={onSaved} />
      )}

      {sheet === "forecast" && <ForecastSheet onClose={() => setSheet(null)} />}

    </>
  );
}

/* Splitwise moves out of a permanent form on the page and into a sheet you open
   by tapping the number you are correcting -- so the current reading stays
   visible while you type over it, and the keypad has somewhere to go. */
function SplitwiseSheet({ current, asOf, expected, onClose, onSaved }: {
  current: number; asOf: string | null; expected: number | null;
  onClose: () => void; onSaved: () => void;
}) {
  // Prefilled with what Droplet worked out rather than with the old reading. If it
  // is right -- which it was to the rupee across the one day there is measured data
  // for either side of -- confirming is one tap and no typing.
  const [value, setValue] = useState(((expected ?? current) / 100).toFixed(2));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  async function submit(e: FormEvent) {
    e.preventDefault();
    const n = Number(value);
    if (!Number.isFinite(n)) {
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

  // What Droplet works out from its own rows, and how far the figure being
  // typed sits from it. Saving a number below the derivation is the one move
  // that silently loses information: the shared rows logged since the last
  // reading get absorbed into the anchor as though Splitwise already knew about
  // them, and the check has nothing left to disagree with. For example, logging a
  // shared bill here before entering it in Splitwise raises the derived position.
  // Saving Splitwise's older figure must retain that difference as unexplained,
  // even though there are no new rows "since" the reading just taken.
  const derived = expected ?? current;
  const typedMinor = Math.round(Number(value) * 100);
  const drift = Number.isFinite(typedMinor) ? typedMinor - derived : 0;

  return (
    <Sheet title="Splitwise"
           subtitle={asOf ? `Last checked ${dmy(asOf)}` : "Never checked"}
           onClose={onClose}>
      <form onSubmit={submit}>
        {/* No explanatory text here [16 Oct 2026], beyond the one-line mismatch notice
            below. What the sheet used to say, for whoever wants it back: log anything
            outstanding BEFORE confirming, because order is the whole of the guidance
            [0029]. Eligibility is "was this row inside the figure you confirmed",
            tested as logged-after rather than dated-after, since the date says nothing
            about when Splitwise learned -- a 13 Sep bill reached it after a 14 Sep
            reading. The proxy fails in one window: a bill Splitwise already had when
            you confirmed, logged here afterwards, counts a second time. Logging first
            closes it. Also said: positive when the group owes you and negative when
            you owe them; the field is prefilled from what you've logged since the last
            reading; and this reading is net worth only -- it touches neither the
            allowance nor the pace. */}
        <label className="label" htmlFor="sw">Net position, rupees</label>
        <input
          id="sw"
          className="input big num"
          type="text"
          inputMode="decimal"
          value={value}
          onChange={(e) => setValue((e.target as HTMLInputElement).value)}
        />
        {drift !== 0 && (
          <p className="notice warn" role="status">
            Droplet has <span className="num">{inrExact(derived)}</span>. You're
            entering <span className="num">{inrExact(Math.abs(drift))}</span>{" "}
            {drift < 0 ? "less" : "more"}.
          </p>
        )}
        <button className="btn" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}

/* Checking the bank.
   ──────────────────────────────────────────────────────────────────────────
   The mirror image of the Splitwise sheet above, and the reversal is the point.
   There the figure you confirm IS net worth and the derivation is the check;
   here the derivation is the balance on every screen and the figure you confirm
   is the check. So this one prefills with the DERIVED balance rather than with a
   previous reading: agreeing is the common case and should be one tap, and the
   number you are agreeing with is the one being tested.

   Nothing here moves the balance. PRD §7 is explicit that a reconciliation is a
   measurement, and `delta_minor` is the size of what escapes the ledger -- bank
   fees, interest, a card hold settling at a different amount, and above all an
   expense never logged. Correcting the balance to match would erase exactly the
   figure being collected. Under ~100.00 a month means the drift figure can be
   trusted; 2,000.00 means something structural is leaking, and it is worth
   knowing in October rather than in December.                                 */
function BankSheet({ derived, rec, onClose, onSaved }: {
  derived: number; rec: Reconciliation | null;
  onClose: () => void; onSaved: () => void;
}) {
  const [value, setValue] = useState((derived / 100).toFixed(2));
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

  const checkedAt = rec?.checked_at ?? null;

  async function submit(e: FormEvent) {
    e.preventDefault();
    const n = Number(value);
    if (!Number.isFinite(n)) {
      setMsg({ ok: false, text: "That isn't a number. Use digits and at most two decimals." });
      return;
    }
    setBusy(true);
    setMsg(null);
    try {
      const delta = await saveReconciliation(n);
      setMsg({
        ok: true,
        // The delta is the whole product of the exercise, so it is said out loud
        // rather than left for the caller to notice on the screen behind.
        text: delta === 0
          ? "Saved — it agrees."
          : `Saved — ${inrExact(Math.abs(delta))} ${delta > 0 ? "more" : "less"} than logged.`,
      });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Bank"
           subtitle={checkedAt ? `Last checked ${dmy(checkedAt)}` : "Never checked"}
           onClose={onClose}>
      {/* Three rows [16 Oct 2026]: what Droplet has now, what you read last time, and
          what that reading disagreed by. The sheet used to carry two more -- "Moved
          since <date>" and "Droplet derived then" -- and a paragraph saying the first
          three need not add up ("moved since" counts rows DATED after the reading; a
          row backdated behind it, or an amount corrected in place [0017], changes the
          derivation on the far side of the anchor and appears in neither). All gone
          by request: the sheet carries no explanatory text. `moved_since_minor` and
          `checked_derived_minor` are still on the view if they are ever wanted back. */}
      <div className="srow"><span className="k">Droplet has</span>
        <span className="v num">{inrExact(derived)}</span></div>
      {checkedAt && (
        <>
          <div className="srow"><span className="k">You read then</span>
            <span className="v num">{inrExact(num(rec!.checked_actual_minor))}</span></div>
          <div className="srow"><span className="k">Unaccounted for then</span>
            <span className="v">
              {num(rec!.checked_delta_minor) === 0 ? "nil" : (
                <>
                  <span className="num">
                    {inrExact(Math.abs(num(rec!.checked_delta_minor)))}
                  </span>
                  {num(rec!.checked_delta_minor) > 0
                    ? " more than logged" : " less than logged"}
                </>
              )}
            </span></div>
        </>
      )}

      <form onSubmit={submit}>
        {/* No explanatory text here [16 Oct 2026]. What it used to say, for whoever
            wants it back: log anything outstanding BEFORE saving, because the delta is
            measured against the ledger as it stands at this instant and a late entry
            gets written down as leakage when it was only lateness, polluting the one
            series that separates "drift can be trusted" from "something structural is
            leaking" [0018]; the field is prefilled with the derived balance so a match
            is one tap; and saving is a measurement that never moves the balance. */}
        <label className="label" htmlFor="bank">What the bank says, rupees</label>
        <input
          id="bank"
          className="input big num"
          type="text"
          inputMode="decimal"
          value={value}
          onChange={(e) => setValue((e.target as HTMLInputElement).value)}
        />
        <button className="btn" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}

/* A balance on a date you pick.
   ──────────────────────────────────────────────────────────────────────────
   Four lines, and the order is the arithmetic: what is there, what you will spend,
   what is owed, what arrives. The projected figure leads because it is the answer,
   but the lines under it are what makes it worth trusting -- a single number with no
   working is either believed too much or not at all.

   The daily average is the only guessed input, labelled as a rate rather than
   a fixed figure. Committed and income are exact: they come from schedules the
   client cannot even read, which is why this is an RPC [0031]. */
function ForecastSheet({ onClose }: { onClose: () => void }) {
  const today = istDate(new Date().toISOString());
  // End of the current month: the stipend lands near it and rent leaves just before,
  // so "do I get to the end of the month" is the question this is usually opened for.
  const [when, setWhen] = useState(endOfMonth(today));
  const [row, setRow] = useState<Forecast | null>(null);
  const [busy, setBusy] = useState(true);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    if (!when) return;
    let live = true;
    setBusy(true);
    setErr(null);
    fetchBalanceOn(when)
      .then((r) => { if (live) { setRow(r); setBusy(false); } })
      .catch((e) => {
        if (live) { setErr(e instanceof Error ? e.message : String(e)); setBusy(false); }
      });
    return () => { live = false; };
  }, [when]);

  const projected = row ? num(row.projected_minor) : 0;

  return (
    <Sheet title="Looking ahead" subtitle="A guess, from what you spend and what is due"
           onClose={onClose}>
      <label className="label" htmlFor="fc-when">On this date</label>
      <input id="fc-when" className="input" type="date" value={when} min={today}
             onChange={(e) => setWhen((e.target as HTMLInputElement).value)} />

      {err && <p className="foot err" role="status">{err}</p>}

      {busy && !err && <p className="sub">Working it out…</p>}

      {row && !busy && !err && (
        <>
          <p className="bigfig num" style={{ marginTop: 18 }}>{inrExact(projected)}</p>
          <p className="biglabel">
            in the bank on {dmy(row.asked_for)}
            {row.days_ahead > 0 && `, ${row.days_ahead} days from now`}
          </p>

          <div style={{ marginTop: 16 }}>
            <div className="lrow"><span className="k">In the bank now</span>
              <span className="v num">{inrExact(num(row.bank_now_minor))}</span></div>
            <div className="lrow">
              <span className="k">
                Spending, at {inrExact(num(row.avg_daily_minor))} a day
              </span>
              <span className="v num">−{inrExact(num(row.discretionary_minor))}</span></div>
            <div className="lrow">
              <span className="k">
                Committed, {row.committed_count} due
              </span>
              <span className="v num">−{inrExact(num(row.committed_minor))}</span></div>
            <div className="lrow">
              <span className="k">
                Coming in, {row.income_count} due
              </span>
              <span className="v num">+{inrExact(num(row.income_minor))}</span></div>
          </div>
        </>
      )}
    </Sheet>
  );
}
