import { useCallback, useEffect, useRef, useState } from "react";
import {
  fetchAccounts, fetchBalanceOn, fetchBalancePath, fetchForecast, fetchMonthly, fetchNetWorth, fetchReconciliation,
  fetchSpendWeeks, fetchSplitwise, fetchTrackingStart, fetchTxns, fetchWeekAhead,
  type AccountBalance, type MonthRow, type NetWorth, type Reconciliation,
  type SpendForecast, type SpendWeek, type SplitwisePosition, type Txn, type WeekAhead,
} from "./api";
import { supabase } from "./supabase";
import { addDays, dm, istDate, mondayOf, num } from "./money";
import { SectionHead, Skeleton, TabIcon, type TabId } from "./Bits";
import AccountSheet from "./AccountSheet";
import TxnSheet from "./TxnSheet";
import AddSheet, { SettleSheet } from "./AddSheet";
import CommitmentsSheet, { AddCommitmentSheet } from "./CommitmentsSheet";
import IncomeSheet from "./IncomeSheet";
import TodayTab from "./TodayTab";
import InsightsTab from "./InsightsTab";
import SpendingTab from "./SpendingTab";
import Wallet, { useWalletPull, type WalletCard } from "./Wallet";
import {
  BankSheet, MoveToSavingsSheet, SavingsMoneyInSheet, SplitwiseSheet,
  StartFreshSheet,
} from "./AccountSheets";
import { useHideOnScroll } from "./useHideOnScroll";

type Data = {
  f: SpendForecast; weeks: SpendWeek[]; accounts: AccountBalance[]; txns: Txn[];
  months: MonthRow[]; nw: NetWorth | null; sw: SplitwisePosition | null;
  recs: Reconciliation[]; ahead: WeekAhead | null; since: string;
};

type Load =
  | { s: "loading" }
  | { s: "error"; message: string }
  | ({ s: "ok" } & Data);

const TABS: [TabId, string][] = [["today", "Today"], ["insights", "Insights"]];

// Every sheet a screen can open. One owner, so a sheet keeps rendering over whichever
// tab is showing and two can never be open at once.
type Open =
  | null | "expense" | "settle" | "commitments" | "addCommitment" | "income"
  | "startFresh" | "splitwise" | "move" | "moneyIn"
  | { bank: string };

const FULL_DATE = new Intl.DateTimeFormat("en-IN",
  { weekday: "long", day: "numeric", month: "long", timeZone: "UTC" });

// What will I have on…: the answer and the path to it, fetched together [0044].
const loadAhead = async (onDate: string) => {
  const [row, path] = await Promise.all([fetchBalanceOn(onDate), fetchBalancePath(onDate)]);
  return { row, path };
};

export default function Home({ email }: { email: string }) {
  const [state, setState] = useState<Load>({ s: "loading" });
  const [tab, setTab] = useState<TabId>("today");
  const [busy, setBusy] = useState(false);
  const [detail, setDetail] = useState<Txn | null>(null);
  const [settings, setSettings] = useState(false);
  const [open, setOpen] = useState<Open>(null);
  const [category, setCategory] = useState<string | null>(null);
  const [condensed, setCondensed] = useState(false);
  const [pull, setPull] = useState(0);

  const scroller = useRef<HTMLDivElement>(null);
  // The tab bar leaves while you scroll down and returns on the first scroll back up.
  const barAway = useHideOnScroll(scroller);
  // On Insights a pull from the top opens the wallet; on Today it refreshes.
  const wallet = useWalletPull(scroller, tab === "insights" && state.s === "ok");

  // keepPrevious: a background refresh that fails leaves the last good numbers on
  // screen rather than replacing them with an error.
  const load = useCallback(async (keepPrevious = false) => {
    setBusy(true);
    try {
      const sunday = addDays(mondayOf(istDate(new Date().toISOString())), 6);
      const [f, weeks, accounts, txns, months, nw, sw, recs, ahead, since] = await Promise.all([
        fetchForecast(), fetchSpendWeeks(), fetchAccounts(), fetchTxns(), fetchMonthly(),
        fetchNetWorth(), fetchSplitwise(), fetchReconciliation(), fetchWeekAhead(sunday),
        fetchTrackingStart(),
      ]);
      // An RLS-blocked read returns 200 with no rows rather than an error. We only
      // render behind a live session, so no forecast row means it genuinely failed.
      if (!f) throw new Error("The weekly forecast returned nothing.");
      setState({ s: "ok", f, weeks, accounts, txns, months, nw: nw[0] ?? null,
                 sw: sw[0] ?? null, recs, ahead, since });
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      setState((prev) => (keepPrevious && prev.s === "ok" ? prev : { s: "error", message }));
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);

  // An installed PWA resumes from the background without remounting, so a mount-only
  // fetch freezes the numbers at whatever they were when the app was last started.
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
  // scrolled away. scrollTop on the container, because the container scrolls.
  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const onScroll = () => setCondensed(el.scrollTop > 44);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [state.s]);

  // A tab change starts at the top and puts the wallet away.
  useEffect(() => {
    scroller.current?.scrollTo({ top: 0 });
    setCondensed(false);
    wallet.setOpen(false);
  }, [tab]);

  // Pull to refresh, on Today only: on Insights the same gesture opens the wallet.
  const pullFrom = useRef<number | null>(null);
  function onTouchStart(e: React.TouchEvent) {
    pullFrom.current = tab === "today" && (scroller.current?.scrollTop ?? 0) <= 0
      ? e.touches[0].clientY : null;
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

  const saved = () => void load(true);
  const ok = state.s === "ok" ? state : null;

  // An open transaction follows the reload, so a correction shows at once: a new date
  // and its "Counts toward" week, a new amount [0049]. Kept as it was if the row has left
  // the fetch window or was deleted (the sheet closes itself on delete).
  const freshTxns = ok?.txns;
  useEffect(() => {
    if (!freshTxns) return;
    setDetail((d) => (d ? freshTxns.find((x) => x.id === d.id) ?? d : d));
  }, [freshTxns]);
  const title = TABS.find(([id]) => id === tab)![1];

  return (
    <div className="app">
      <div className={"navbar" + (condensed ? " on" : "")} aria-hidden={!condensed}>
        <div className="inner"><h2>{title}</h2></div>
      </div>

      <div ref={scroller} className="scroller"
           onTouchStart={onTouchStart} onTouchMove={onTouchMove} onTouchEnd={onTouchEnd}>
        {(pull > 0 || busy) && ok && tab === "today" && (
          <div className={"ptr" + (busy ? " spin" : "")}
               style={{ transform: `translateY(${busy ? 8 : pull * 0.6}px)`,
                        opacity: busy ? 1 : Math.min(1, pull / 56) }}>
            <i />
          </div>
        )}

        <main className="page">
          {ok && tab === "insights" && (
            <Wallet cards={walletCards(ok)} netWorth={ok.nw ? num(ok.nw.net_worth_minor) : null}
                    open={wallet.open} pull={wallet.pull}
                    onOpen={() => wallet.setOpen(true)} onClose={() => wallet.setOpen(false)}
                    actions={{
                      onCheck: (c) => setOpen(c.kind === "split" ? "splitwise" : { bank: c.id }),
                      onMove: () => setOpen("move"),
                      onMoneyIn: () => setOpen("moneyIn"),
                    }} />
          )}

          <div className="header">
            <div>
              <h1 className="title">{title}</h1>
              {tab === "today" && ok && (
                <p className="subtitle">{FULL_DATE.format(new Date(ok.f.today + "T00:00:00Z"))}</p>
              )}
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
              <p className="muted" style={{ fontSize: 14 }}>{state.message}</p>
              <button className="btn slim" onClick={() => void load()} disabled={busy}>
                {busy ? "Retrying…" : "Try again"}
              </button>
            </div>
          )}

          {ok && tab === "today" && (
            <TodayTab f={ok.f} ahead={ok.ahead} txns={ok.txns} today={ok.f.today}
                      onAdd={() => setOpen("expense")}
                      onSettle={() => setOpen("settle")}
                      onOneOff={() => setOpen("addCommitment")}
                      onCommitments={() => setOpen("commitments")}
                      onIncome={() => setOpen("income")} />
          )}

          {ok && tab === "insights" && (
            <>
              <InsightsTab f={ok.f} weeks={ok.weeks} txns={ok.txns} months={ok.months}
                           since={ok.since}
                           loadAhead={loadAhead}
                           onStartFresh={() => setOpen("startFresh")}
                           onBills={() => setOpen("commitments")}
                           netWorthNow={ok.nw ? num(ok.nw.net_worth_minor) : null} />
              <SectionHead title="Transactions" />
              <SpendingTab today={ok.f.today} weekStart={ok.f.week_start} since={ok.since}
                           txns={ok.txns} category={category}
                           onCategory={setCategory} onOpenTxn={setDetail} />
            </>
          )}
        </main>
      </div>

      <nav className={"tabbar" + (barAway ? " away" : "")} aria-label="Sections"
           style={{ "--tab-count": TABS.length } as React.CSSProperties}>
        {TABS.map(([id, label]) => (
          <button key={id} type="button" className={"tabitem" + (tab === id ? " on" : "")}
                  onClick={() => setTab(id)} aria-current={tab === id ? "page" : undefined}>
            <TabIcon id={id} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      {detail && ok && (
        <TxnSheet t={detail} startsOn={ok.f.starts_on} onClose={() => setDetail(null)}
                  onSaved={saved} />
      )}

      {open === "expense" && <AddSheet onClose={() => setOpen(null)} onSaved={saved} />}
      {open === "settle" && <SettleSheet onClose={() => setOpen(null)} onSaved={saved} />}
      {open === "commitments" && <CommitmentsSheet onClose={() => setOpen(null)} onSaved={saved} />}
      {open === "addCommitment" && <AddCommitmentSheet onClose={() => setOpen(null)} onSaved={saved} />}
      {open === "income" && <IncomeSheet onClose={() => setOpen(null)} onSaved={saved} />}
      {open === "move" && <MoveToSavingsSheet onClose={() => setOpen(null)} onSaved={saved} />}
      {open === "moneyIn" && <SavingsMoneyInSheet onClose={() => setOpen(null)} onSaved={saved} />}
      {open === "startFresh" && ok && (
        <StartFreshSheet weekly={ok.f.weekly_minor === null ? null : num(ok.f.weekly_minor)}
                         onClose={() => setOpen(null)} onSaved={saved} />
      )}
      {open === "splitwise" && ok && (
        <SplitwiseSheet current={ok.nw ? num(ok.nw.assets_minor) : 0}
                        asOf={ok.nw?.assets_as_of ?? null}
                        expected={ok.sw ? num(ok.sw.expected_minor) : null}
                        onClose={() => setOpen(null)} onSaved={saved} />
      )}
      {open !== null && typeof open === "object" && ok && (() => {
        const acct = ok.accounts.find((a) => a.account_id === open.bank);
        if (!acct) return null;
        return (
          <BankSheet accountId={acct.account_id} name={acct.name}
                     derived={num(acct.balance_minor)}
                     rec={ok.recs.find((r) => r.account_id === acct.account_id) ?? null}
                     onClose={() => setOpen(null)} onSaved={saved} />
        );
      })()}

      {settings && (
        <AccountSheet email={email} onClose={() => setSettings(false)}
                      onSignOut={() => void supabase.auth.signOut()} />
      )}
    </div>
  );
}

/* The wallet's cards, in a fixed order: where money is spent from, where it is kept,
   and what you are owed. Each foot says how old the last check is, and what it found,
   so a stale or disagreeing figure is visible the moment the card is revealed. */
function walletCards(d: Data): WalletCard[] {
  const cards: WalletCard[] = [];
  for (const role of ["spending", "savings"] as const) {
    const a = d.accounts.find((x) => x.role === role);
    if (!a) continue;
    const rec = d.recs.find((r) => r.account_id === a.account_id) ?? null;
    const leak = rec?.checked_at ? num(rec.checked_delta_minor) : 0;
    cards.push({
      id: a.account_id,
      kind: role === "spending" ? "spend" : "save",
      name: a.name,
      caption: role === "spending" ? "Spending" : "Not for spending",
      minor: num(a.balance_minor),
      foot: !rec?.checked_at ? "Never checked"
        : leak !== 0 ? `Off by ${inrExactShort(leak)} when checked ${dm(rec.checked_at)}`
        : `Checked ${dm(rec.checked_at)}, it agreed`,
    });
  }
  const position = d.nw ? num(d.nw.assets_minor) : null;
  if (position !== null) {
    const unexplained = d.sw ? num(d.sw.unexplained_minor) : 0;
    const asOf = d.nw?.assets_as_of ?? null;
    cards.push({
      id: "splitwise",
      kind: "split",
      name: "Splitwise",
      caption: position >= 0 ? "Owed to you" : "You owe",
      minor: position,
      foot: unexplained !== 0
        ? `Reading was ${inrExactShort(unexplained)} ${unexplained > 0 ? "below" : "above"}`
        : asOf ? `Reading confirmed ${dm(asOf)}` : "Never confirmed",
    });
  }
  return cards;
}

const inrExactShort = (minor: number) =>
  "₹" + new Intl.NumberFormat("en-IN", { maximumFractionDigits: 2 }).format(Math.abs(minor) / 100);

function initials(email: string): string {
  const name = email.split("@")[0].replace(/[^a-zA-Z]+/g, " ").trim();
  if (!name) return "·";
  const parts = name.split(/\s+/);
  return (parts.length > 1
    ? parts[0][0] + parts[parts.length - 1][0]
    : name.slice(0, 2)).toUpperCase();
}

/* Skeletons shaped like the screen they stand in for, so nothing reflows when the
   data lands. */
function LoadingScreen() {
  return (
    <div aria-busy="true" aria-label="Loading">
      <Skeleton h={190} />
      <Skeleton h={88} mt={18} />
      <Skeleton h={62} mt={26} />
      <Skeleton h={56} mt={12} />
    </div>
  );
}
