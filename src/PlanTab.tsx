import { useState, type FormEvent } from "react";
import { dmy, inrExact, num } from "./money";
import { saveReconciliation, saveSplitwise, type GoalProjection, type GoalState,
         type NetWorth, type Reconciliation, type SplitwisePosition, type Txn }
  from "./api";
import { Card, Icon, SectionHead } from "./Bits";
import Sheet from "./Sheet";
import SpendingTab from "./SpendingTab";
import CommitmentsSheet, { AddCommitmentSheet } from "./CommitmentsSheet";
import IncomeSheet from "./IncomeSheet";

/* Plan.
   ──────────────────────────────────────────────────────────────────────────
   Progress against the horizon, where you stand, and the baselines underneath.

   No landing projection. It used to lead this screen -- a build-up ending in
   what the account holds on the target date -- and it was removed on purpose,
   not for space. The target is measured AFTER the bills that fall just past the
   goal: 20 Dec rent and the Dec/Jan recharges, 18,477.00 in all. So the balance
   on 19 Dec always reads about eighteen thousand above target, and every rupee
   of that gap is already owed. However the figure was captioned, it looked like
   money you had spare.

   v_goal_projection still computes it, and PlanTab still reads that view for the
   baseline figures below. Only the landing figure is off the screen.

   Three blocks, in this order: where you stand, the arithmetic behind it, then
   every transaction. The Progress card came off -- two bars comparing elapsed
   days against spent budget, which is the same comparison the path on Insights
   draws over seventeen points instead of two.

   The ledger lives here now rather than in a tab of its own. It was a whole tab
   for a screen nobody opens to browse; it is the evidence under the position,
   and putting it there is what freed the fourth slot in the tab bar. */

export default function PlanTab({ g, nw, proj, sw, rec, txns, category, onCategory,
                                 onOpenTxn, onSaved }: {
  g: GoalState;
  nw: NetWorth | null;
  proj: GoalProjection | null;
  sw: SplitwisePosition | null;
  rec: Reconciliation | null;
  txns: Txn[];
  category: string | null;
  onCategory: (c: string | null) => void;
  onOpenTxn: (t: Txn) => void;
  onSaved: () => void;
}) {
  const [sheet, setSheet] = useState<
    null | "splitwise" | "bank" | "commitments" | "addCommitment" | "income"
  >(null);

  const cash = nw ? num(nw.cash_minor) : 0;
  const assets = nw ? num(nw.assets_minor) : 0;
  const net = nw ? num(nw.net_worth_minor) : 0;

  // Colour the week-vs-baseline comparison only when it is like for like. A
  // six-day week is below the baseline by arithmetic, not by anything you did.
  const fullWeek = g.days_in_week === 7;

  // What the shared rows logged since your last confirmation imply the position
  // should be, minus what you confirmed. Not fed into net worth on purpose -- the
  // confirmed figure is the measured one, this is inferred, and a gap means
  // something happened on Splitwise that was never logged here.
  const gap = sw ? num(sw.expected_minor) - num(sw.confirmed_minor) : 0;

  // The bank's counterpart, and the mirror image of it: here the DERIVED figure is
  // the one on the screen and the confirmed reading is the check. Nothing about a
  // reconciliation moves the balance -- delta_minor is the size of what leaks past
  // the ledger, and a leak that patches itself cannot be measured.
  const everChecked = rec !== null && rec.checked_at !== null;
  const leak = everChecked ? num(rec!.checked_delta_minor) : 0;

  return (
    <>
      <SectionHead title="Position" />
      <Card>
        <p className="bigfig num">{inrExact(net)}</p>
        <p className="biglabel">Net worth</p>
        <div style={{ marginTop: 12, borderTop: "1px solid var(--line)" }}>
          <button type="button" className="prow" onClick={() => setSheet("bank")}>
            <span>
              Bank
              {everChecked && <em className="chip date">{dmy(rec!.checked_at!)}</em>}
            </span>
            <span className="trail">
              <span className="v num">{inrExact(cash)}</span>
              <span className="go"><Icon name="right" /></span>
            </span>
          </button>
          <button type="button" className="prow" onClick={() => setSheet("splitwise")}>
            <span>
              Splitwise
              {nw?.assets_as_of && <em className="chip date">{dmy(nw.assets_as_of)}</em>}
            </span>
            <span className="trail">
              <span className="v num">{inrExact(assets)}</span>
              <span className="go"><Icon name="right" /></span>
            </span>
          </button>
        </div>
        {gap !== 0 && (
          <p className="notice warn">
            What you've logged since implies{" "}
            <span className="num">{inrExact(num(sw!.expected_minor))}</span> —{" "}
            <span className="num">{inrExact(Math.abs(gap))}</span>{" "}
            {gap > 0 ? "more" : "less"} than the reading above. Something moved on
            Splitwise that never reached here. Tap to check.
          </p>
        )}
        {!everChecked ? (
          <p className="notice warn">
            Never checked against the bank. Until it is, an unlogged expense is
            invisible — nothing exists for it to disagree with. Tap to check.
          </p>
        ) : leak !== 0 ? (
          <p className="notice warn">
            Last checked {dmy(rec!.checked_at!)}: the bank held{" "}
            <span className="num">{inrExact(Math.abs(leak))}</span>{" "}
            {leak > 0 ? "more" : "less"} than this. That gap is spending that never
            reached the ledger, or reached it twice.
          </p>
        ) : (
          <p className="sub">
            Derived from what you've logged, not read from the bank. Checked{" "}
            {dmy(rec!.checked_at!)}, and it agreed to the rupee.
          </p>
        )}
      </Card>

      {/* Open, not a disclosure. Four rows and a paragraph do not earn a tap,
          and with the Progress card gone this is the only place the baseline
          appears at all -- a figure the whole allowance is derived from should
          not need finding. */}
      <SectionHead title="The numbers behind it" />
      <Card>
        <div>
            <div className="lrow">
              <span className="k">Weekly baseline</span>
              <span className="v num">{inrExact(num(g.baseline_weekly_minor))}</span>
            </div>
            {proj && (
              <div className="lrow">
                <span className="k">Daily baseline</span>
                <span className="v num">{inrExact(num(proj.baseline_daily_minor))}</span>
              </div>
            )}
            <div className="lrow">
              <span className="k">
                {fullWeek ? "This week" : `This week (${g.days_in_week} days, prorated)`}
              </span>
              <span className="v num">{inrExact(num(g.allowance_this_week_minor))}</span>
            </div>
            <div className="lrow">
              <span className="k">Cumulative drift</span>
              <span className="v num">
                {num(g.cumulative_drift_minor) === 0
                  ? "nil" : inrExact(num(g.cumulative_drift_minor))}
              </span>
            </div>
            <p className="sub">
              Spending never moves the baseline. Only a logged goal change does.
              This week differs from it by two things: a short week at either end of
              the horizon is prorated, and a closed week applies its drift correction.
            </p>
        </div>
      </Card>

      {/* Adding one or cancelling one moves baseline_weekly_minor the same way
          scripts/change-committed.sql already does by hand -- see api.ts. */}
      <SectionHead title="Commitments" />
      <Card>
        <button type="button" className="prow" onClick={() => setSheet("commitments")}>
          <span>What posts itself</span>
          <span className="trail">
            <span className="go"><Icon name="right" /></span>
          </span>
        </button>
        <button type="button" className="prow" onClick={() => setSheet("income")}>
          <span>What's coming in</span>
          <span className="trail">
            <span className="go"><Icon name="right" /></span>
          </span>
        </button>
      </Card>

      {/* The ledger, at the bottom because it is evidence rather than a summary.
          It was its own tab; the tab bar is three items now and this is where
          the rows belong -- under the position they add up to. */}
      <SectionHead title="Every transaction" />
      <SpendingTab g={g} txns={txns} category={category}
                   onCategory={onCategory} onOpenTxn={onOpenTxn} />

      {sheet === "bank" && (
        <BankSheet derived={cash} rec={rec}
                   onClose={() => setSheet(null)} onSaved={onSaved} />
      )}

      {sheet === "splitwise" && (
        <SplitwiseSheet current={assets} asOf={nw?.assets_as_of ?? null}
                        expected={sw ? num(sw.expected_minor) : null}
                        onClose={() => setSheet(null)} onSaved={onSaved} />
      )}

      {sheet === "commitments" && (
        <CommitmentsSheet onClose={() => setSheet(null)} onSaved={onSaved}
                           onAdd={() => setSheet("addCommitment")} />
      )}

      {sheet === "addCommitment" && (
        <AddCommitmentSheet onClose={() => setSheet(null)} onSaved={onSaved} />
      )}

      {sheet === "income" && (
        <IncomeSheet onClose={() => setSheet(null)} onSaved={onSaved} />
      )}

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
      const savedFor = await saveSplitwise(n);
      setMsg({ ok: true, text: `Saved for ${dmy(savedFor)}` });
      onSaved();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : String(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet title="Splitwise"
           subtitle={asOf ? `Last checked ${dmy(asOf)}` : "Never checked"}
           onClose={onClose}>
      <form onSubmit={submit}>
        <label className="label" htmlFor="sw">Net position, rupees</label>
        <input
          id="sw"
          className="input big num"
          type="text"
          inputMode="decimal"
          value={value}
          onChange={(e) => setValue((e.target as HTMLInputElement).value)}
        />
        <p className="sub">
          Positive when the group owes you, negative when you owe them.
          {expected !== null && expected !== current && (
            <> Prefilled from what you've logged since{" "}
              {asOf ? dmy(asOf) : "your last check"}; you last confirmed{" "}
              <span className="num">{inrExact(current)}</span>.</>
          )}
        </p>
        <p className="why">
          Net worth only. Shared spend is per transaction now, so this reading
          touches neither your allowance nor your pace — stale, it makes the figure
          above it wrong and nothing else.
        </p>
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
  const moved = rec && rec.moved_since_minor !== null ? num(rec.moved_since_minor) : null;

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
          ? "Saved — it agrees to the rupee."
          : `Saved — ${inrExact(Math.abs(delta))} ${delta > 0 ? "more" : "less"} `
            + "than the ledger accounts for.",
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
      {/* Every row is dated, in words. An undated "Droplet derives / You read" pair
          invites reading them as two sides of one comparison when they are days
          apart, and the pair that IS a comparison is the historical one -- what you
          read against what Droplet derived at that same moment.

          The three figures do NOT have to add up, and the sub below says so. "Moved
          since" counts rows DATED after the reading; a row backdated behind it, or an
          amount corrected in place [0017], changes the derivation on the far side of
          the anchor and appears in neither. Measured on the live ledger the day this
          shipped, that accounted for 5.00 of a 19,894.76 reading. */}
      <div className="srow"><span className="k">Droplet derives now</span>
        <span className="v num">{inrExact(derived)}</span></div>
      {checkedAt && (
        <>
          {moved !== null && (
            <div className="srow">
              <span className="k">Moved since {dmy(checkedAt)}</span>
              <span className="v num">{inrExact(moved)}</span></div>
          )}
          <div className="srow"><span className="k">You read then</span>
            <span className="v num">{inrExact(num(rec!.checked_actual_minor))}</span></div>
          <div className="srow"><span className="k">Droplet derived then</span>
            <span className="v num">{inrExact(num(rec!.checked_derived_minor))}</span></div>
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
          <p className="sub">
            The last two are the comparison. The first three need not add up: moved
            since counts entries dated after that reading, and one backdated behind it
            — or corrected in place — moves the balance without appearing there.
          </p>
        </>
      )}

      <form onSubmit={submit}>
        <label className="label" htmlFor="bank">What the bank says, rupees</label>
        <input
          id="bank"
          className="input big num"
          type="text"
          inputMode="decimal"
          value={value}
          onChange={(e) => setValue((e.target as HTMLInputElement).value)}
        />
        <p className="sub">
          Prefilled with what Droplet derives, so confirming a match is one tap.
          Type over it with the figure in your bank app.
        </p>
        <p className="why">
          A measurement, not a correction. Saving it does not move the balance and
          cannot. The difference is the point: it is spending that never reached the
          ledger, and the only way an unlogged expense becomes visible.
        </p>
        <button className="btn" disabled={busy}>{busy ? "Saving…" : "Save"}</button>
        {msg && <p className={"foot " + (msg.ok ? "" : "err")} role="status">{msg.text}</p>}
      </form>
    </Sheet>
  );
}
