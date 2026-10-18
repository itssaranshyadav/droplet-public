import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchDrift, fetchGoal, fetchMonthly, fetchNetWorth, fetchProjection,
  fetchReconciliation, fetchSplitwise, fetchTxns,
  type DriftRow, type GoalProjection, type GoalState, type MonthRow, type NetWorth,
  type Reconciliation, type SplitwisePosition, type Txn,
} from "./api";
import { supabase } from "./supabase";
import { monthName, weekday } from "./money";
import { Card, SectionHead, Skeleton, TabIcon, type TabId } from "./Bits";
import Sheet from "./Sheet";
import TxnSheet from "./TxnSheet";
import AddSheet, { SettleSheet } from "./AddSheet";
import CommitmentsSheet, { AddCommitmentSheet } from "./CommitmentsSheet";
import IncomeSheet from "./IncomeSheet";
import TodayTab from "./TodayTab";
import InsightsTab from "./InsightsTab";
import SpendingTab from "./SpendingTab";
import { useHideOnScroll } from "./useHideOnScroll";

type Load =
  | { s: "loading" }
  | { s: "empty" }
  | { s: "error"; message: string }
  | { s: "ok"; g: GoalState; drift: DriftRow[]; txns: Txn[]; nw: NetWorth | null;
      proj: GoalProjection | null; months: MonthRow[]; sw: SplitwisePosition | null;
      rec: Reconciliation | null };

const TABS: [TabId, string][] = [
  ["today", "Today"], ["insights", "Insights"],
];

export default function Home({ email }: { email: string }) {
  const [state, setState] = useState<Load>({ s: "loading" });
  const [tab, setTab] = useState<TabId>("today");
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<Txn | null>(null);
  const [settings, setSettings] = useState(false);
  /* Today's four buttons and Plan's two rows open the same four sheets, so the
     state lives here rather than in either tab -- one owner, and the sheets keep
     rendering over whichever tab is showing. */
  const [adding, setAdding] = useState<
    null | "expense" | "settle" | "commitments" | "addCommitment" | "income"
  >(null);
  const [category, setCategory] = useState<string | null>(null);
  const [condensed, setCondensed] = useState(false);
  const [pull, setPull] = useState(0);

  const scroller = useRef<HTMLDivElement>(null);
  // The tab bar leaves while you scroll down and returns on the first scroll back up.
  const barAway = useHideOnScroll(scroller);

  // keepPrevious: a background refresh that fails leaves the last good numbers
  // on screen rather than replacing them with an error. Losing the network
  // should not blank a screen that was already correct.
  const load = useCallback(async (keepPrevious = false) => {
    setBusy(true);
    try {
      const [goals, drift, txns, nw, proj, months, sw, rec] = await Promise.all([
        fetchGoal(), fetchDrift(), fetchTxns(), fetchNetWorth(), fetchProjection(),
        fetchMonthly(), fetchSplitwise(), fetchReconciliation(),
      ]);
      // An RLS-blocked read returns 200 with an empty array, not an error. We
      // only render behind a live session, so no rows here means the goal row is
      // genuinely absent rather than the read being refused.
      setState(goals.length === 0
        ? { s: "empty" }
        : { s: "ok", g: goals[0], drift, txns, nw: nw[0] ?? null,
            proj: proj[0] ?? null, months, sw: sw[0] ?? null, rec: rec[0] ?? null });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setState((prev) => (keepPrevious && prev.s === "ok" ? prev : { s: "error", message }));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // An installed PWA resumes from the background without remounting, so a
  // mount-only fetch freezes the numbers at whatever they were when the app was
  // last cold started: you log through the Shortcut, open Droplet, and read
  // yesterday.
  useEffect(() => {
    const wake = () => {
      if (document.visibilityState === "visible") void load(true);
    };
    document.addEventListener("visibilitychange", wake);
    window.addEventListener("pageshow", wake);
    window.addEventListener("online", wake);
    return () => {
      document.removeEventListener("visibilitychange", wake);
      window.removeEventListener("pageshow", wake);
      window.removeEventListener("online", wake);
    };
  }, [load]);

  // The large title stays in the flow and a compact one fades in once it has
  // scrolled away. Reading scrollTop on the container rather than the document,
  // because the container is what scrolls.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => setCondensed(el.scrollTop > 44);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [state.s]);

  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
    setCondensed(false);
  }, [tab]);

  // Pull to refresh. The automatic refreshes cover the case that matters --
  // logging through the Shortcut and reopening the app -- but there is no way
  // to ask for fresh numbers while it is already in front of you, and reaching
  // for the gesture is the first thing anyone tries.
  const pullFrom = useRef<number | null>(null);
  function onTouchStart(e: React.TouchEvent) {
    pullFrom.current = (scroller.current?.scrollTop ?? 0) <= 0 ? e.touches[0].clientY : null;
  }
  function onTouchMove(e: React.TouchEvent) {
    if (pullFrom.current === null || busy) return;
    const dy = e.touches[0].clientY - pullFrom.current;
    setPull(dy > 0 ? Math.min(dy * 0.5, 90) : 0);
  }
  function onTouchEnd() {
    if (pull > 56 && !busy) void load(true);
    setPull(0);
    pullFrom.current = null;
  }

  const g = state.s === "ok" ? state.g : null;
  // One line, not two: "Sun, 30 August" rather than a weekday eyebrow stacked
  // over the date. The full weekday name was tried first and rejected: at the
  // width available beside the avatar on a 320px phone, "Wednesday, 28
  // September" and combinations like it wrap to a second line regardless of
  // font size short of making the title look like body text -- checked
  // against all 168 weekday/month/day-length combinations, not just today's.
  // The abbreviated form is the same one already used in the feed.
  const heading = tab === "today" && g
    ? { title: `${weekday(g.today)}, ${Number(g.today.slice(8, 10))} ${monthName(g.today)}` }
    : { title: TABS.find(([id]) => id === tab)![1] };

  return (
    <div className="app">
      <div className={"navbar" + (condensed ? " on" : "")} aria-hidden={!condensed}>
        <div className="inner"><h2>{TABS.find(([id]) => id === tab)![1]}</h2></div>
      </div>

      <div ref={scroller} className="scroller"
           onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd}>
        {(pull > 0 || busy) && state.s === "ok" && (
          <div className={"ptr" + (busy ? " spin" : "")}
               style={{ transform: `translateY(${busy ? 8 : pull * 0.6}px)`,
                        opacity: busy ? 1 : Math.min(1, pull / 56) }}>
            <i />
          </div>
        )}

        <main className="page">
          <div className="header">
            <div>
              <h1 className="title">{heading.title}</h1>
            </div>
            <button type="button" className="avatar" onClick={() => setSettings(true)}
                    aria-label="Account and settings">
              <span aria-hidden="true">{initials(email)}</span>
            </button>
          </div>

          {state.s === "loading" && <LoadingScreen />}

          {state.s === "error" && (
            <div className="empty">
              <p className="err">Could not load.</p>
              <p className="muted" style={{ fontSize: 14, marginTop: 6 }}>{state.message}</p>
              <button className="btn slim" onClick={() => void load()} disabled={busy}>
                {busy ? "Retrying…" : "Try again"}
              </button>
            </div>
          )}

          {state.s === "empty" && (
            <p className="empty">Signed in, but no primary goal exists yet.</p>
          )}

          {state.s === "ok" && (
            <>
              {tab === "today" && (
                <TodayTab g={state.g} drift={state.drift} txns={state.txns}
                          onAdd={() => setAdding("expense")}
                          onCredits={() => setAdding("settle")}
                          onOneOff={() => setAdding("addCommitment")}
                          onCommitments={() => setAdding("commitments")}
                          onIncome={() => setAdding("income")} />
              )}
              {tab === "insights" && (
                <>
                  <InsightsTab g={state.g} drift={state.drift} txns={state.txns}
                               proj={state.proj} months={state.months}
                               nw={state.nw} sw={state.sw} rec={state.rec}
                               onSaved={() => void load(true)}
                               // The ledger is the rest of this same tab now, so
                               // picking a mover just filters it -- no tab to go to.
                               onCategory={setCategory} />
                  <SectionHead title="Transactions" />
                  <SpendingTab g={state.g} txns={state.txns} category={category}
                               onCategory={setCategory} onOpenTxn={setDetail} />
                </>
              )}
            </>
          )}
        </main>
      </div>

      <nav className={"tabbar" + (barAway ? " away" : "")} aria-label="Sections"
           style={{ "--tab-count": TABS.length } as React.CSSProperties}>
        {TABS.map(([id, label]) => (
          <button key={id} type="button"
                  className={"tabitem" + (tab === id ? " on" : "")}
                  onClick={() => setTab(id)}
                  aria-current={tab === id ? "page" : undefined}>
            <TabIcon id={id} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      {detail && g && (
        <TxnSheet t={detail} g={g} onClose={() => setDetail(null)}
                  onSaved={() => void load(true)} />
      )}

      {adding === "expense" && (
        <AddSheet onClose={() => setAdding(null)} onSaved={() => void load(true)} />
      )}
      {adding === "settle" && (
        <SettleSheet onClose={() => setAdding(null)} onSaved={() => void load(true)} />
      )}
      {adding === "commitments" && (
        <CommitmentsSheet onClose={() => setAdding(null)} onSaved={() => void load(true)} />
      )}
      {adding === "addCommitment" && (
        <AddCommitmentSheet onClose={() => setAdding(null)}
                            onSaved={() => void load(true)} />
      )}
      {adding === "income" && (
        <IncomeSheet onClose={() => setAdding(null)} onSaved={() => void load(true)} />
      )}

      {settings && (
        <Sheet title="Account" onClose={() => setSettings(false)}>
          <div className="lrow">
            <span className="k">Signed in</span>
            <span className="v" style={{ fontWeight: 500 }}>{email}</span>
          </div>
          <div className="lrow">
            <span className="k">Logging</span>
            <span className="v" style={{ fontWeight: 500 }}>iPhone Shortcut</span>
          </div>
          <div className="lrow">
            <span className="k">Corrections</span>
            <span className="v" style={{ fontWeight: 500 }}>Tap any entry [0017]</span>
          </div>
          <p className="foot">
            The Shortcut logs what you paid for yourself. Anything shared — a split
            bill, someone else's card — goes through Add Expense on Today. Squaring
            a debt either way, and money arriving for any other reason, goes through
            Settle up beside it.
          </p>
          <button className="btn quiet" onClick={() => void supabase.auth.signOut()}>
            Sign out
          </button>
        </Sheet>
      )}
    </div>
  );
}

function initials(email: string): string {
  const name = email.split("@")[0].replace(/[^a-zA-Z]+/g, " ").trim();
  if (!name) return "·";
  const parts = name.split(/\s+/);
  return (parts.length > 1
    ? parts[0][0] + parts[parts.length - 1][0]
    : name.slice(0, 2)).toUpperCase();
}

/* Skeletons shaped like the screen they stand in for, so nothing reflows when
   the data lands. "Loading…" centred in the viewport told you the app was
   working and nothing about what was coming. */
function LoadingScreen() {
  return (
    <div aria-busy="true" aria-label="Loading">
      <div style={{ display: "grid", placeItems: "center", padding: "24px 0 8px" }}>
        <div className="sk" style={{ width: 190, height: 110, borderRadius: 999 }} />
      </div>
      <div style={{ display: "grid", placeItems: "center", gap: 8, padding: "16px 0 8px" }}>
        <Skeleton h={13} w="60%" />
        <Skeleton h={13} w="42%" />
      </div>
      <SectionHead title="This week" />
      <Card>
        <Skeleton h={56} />
        <Skeleton h={6} mt={14} />
        <Skeleton h={13} w="70%" mt={12} />
      </Card>
      <SectionHead title="Where it's going" />
      <Card>
        <Skeleton h={10} />
        <Skeleton h={13} w="80%" mt={16} />
        <Skeleton h={13} w="66%" mt={12} />
      </Card>
    </div>
  );
}
