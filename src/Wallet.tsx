import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { inrExact } from "./money";

/* The wallet.
   ──────────────────────────────────────────────────────────────────────────
   Every balance in the app, and nowhere else: the bank, Savings, Splitwise, as cards
   you swipe between. It sits hidden above Insights and opens with a pull down
   from the top of the page, so nothing on a screen someone else can see carries
   a balance.

   Two layers of privacy, by request:
     1. Hidden until pulled. Leaving the app closes it again.
     2. Every amount is hidden until its card is tapped -- not blurred, absent: the
        figure is not in the page until then, so a screenshot, a screen reader or a
        zoom cannot recover it. The bullets are only the look of "hidden".

   A gesture alone would lock out anyone who cannot make it, so a "Show accounts"
   button sits first in the page's tab order, invisible until it takes focus.

   Presentational: the caller builds the cards and owns what each action opens.  */

export type WalletCard = {
  id: string;
  kind: "spend" | "save" | "split";
  name: string;
  caption: string;  // "Spending", "Savings", "Owed to you", "You owe"
  minor: number;    // signed for Splitwise (+ owed to you, − you owe); absolute for the banks
  foot?: string;    // "Checked 3 days ago"
};

// Splitwise carries its sign in front of the figure so it cannot be misread; banks do not.
const fig = (c: WalletCard) =>
  c.kind === "split" ? (c.minor < 0 ? "−" : "+") + inrExact(Math.abs(c.minor)) : inrExact(c.minor);

export type WalletActions = {
  onCheck: (card: WalletCard) => void;   // bank check or Splitwise reading
  onMove: () => void;                    // bank -> Savings transfer
  onMoneyIn: () => void;                 // the rare other credit into Savings
};

const REVEAL_AT = 72;   // px of (damped) pull that opens it on release
const DAMP = 0.55;

/* The pull. Listens on the page's own scroller rather than on the wallet, because
   at the moment the gesture starts the wallet has no height to touch. Starts only
   at the very top with the wallet closed, holds the page still while the wallet
   follows the thumb (a non-passive touchmove is the only way to stop iOS's
   rubber-band), and decides on release. */
export function useWalletPull(scroller: RefObject<HTMLElement>, enabled: boolean) {
  const [open, setOpen] = useState(false);
  const [pull, setPull] = useState(0);
  const openRef = useRef(open);
  openRef.current = open;

  useEffect(() => {
    const el = scroller.current;
    if (!el || !enabled) return;
    let from: number | null = null;
    let travel = 0;
    const start = (e: TouchEvent) => {
      from = el.scrollTop <= 0 && !openRef.current ? e.touches[0].clientY : null;
      travel = 0;
    };
    const move = (e: TouchEvent) => {
      if (from === null) return;
      travel = Math.max(0, e.touches[0].clientY - from) * DAMP;
      if (travel > 0) e.preventDefault();
      setPull(travel);
    };
    const end = () => {
      if (from !== null && travel >= REVEAL_AT) setOpen(true);
      from = null;
      travel = 0;
      setPull(0);
    };
    el.addEventListener("touchstart", start, { passive: true });
    el.addEventListener("touchmove", move, { passive: false });
    el.addEventListener("touchend", end);
    el.addEventListener("touchcancel", end);
    return () => {
      el.removeEventListener("touchstart", start);
      el.removeEventListener("touchmove", move);
      el.removeEventListener("touchend", end);
      el.removeEventListener("touchcancel", end);
    };
  }, [scroller, enabled]);

  // Leaving the app -- switching away, locking the phone -- puts it away.
  useEffect(() => {
    const hide = () => { if (document.visibilityState === "hidden") setOpen(false); };
    document.addEventListener("visibilitychange", hide);
    return () => document.removeEventListener("visibilitychange", hide);
  }, []);

  return { open, setOpen, pull };
}

export default function Wallet({ cards, netWorth, open, pull, onOpen, onClose, actions }: {
  cards: WalletCard[];
  // Every card added up, Splitwise included [0032]. Shown without a tap [22 Nov 2026].
  netWorth: number | null;
  open: boolean;
  pull: number;
  onOpen: () => void;
  onClose: () => void;
  actions: WalletActions;
}) {
  const inner = useRef<HTMLDivElement>(null);
  const strip = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(0);
  const [active, setActive] = useState(0);

  // The open height is whatever the contents measure, kept current as they change
  // -- a font arriving, the text size, the actions row swapping with the card.
  useLayoutEffect(() => {
    const el = inner.current;
    if (!el) return;
    setFull(el.scrollHeight);
    const ro = new ResizeObserver(() => setFull(el.scrollHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // The "Show accounts" button unmounts the moment the wallet opens, which dropped
  // keyboard focus to <body>. Hand it to the wallet's first control instead -- only when
  // focus was lost, so a pull-to-open by touch does not steal it from anywhere.
  useEffect(() => {
    if (!open || document.activeElement !== document.body) return;
    inner.current?.querySelector<HTMLElement>("button:not([tabindex='-1'])")?.focus();
  }, [open]);

  // Every figure shows as soon as the wallet is open [22 Nov 2026, "remove those taps to
  // see from everywhere"]; closing returns the strip to the first card.
  useEffect(() => {
    if (!open) { setActive(0); strip.current?.scrollTo({ left: 0 }); }
  }, [open]);

  function onStripScroll() {
    const el = strip.current;
    const first = el?.firstElementChild as HTMLElement | null;
    if (!el || !first) return;
    const step = first.offsetWidth + (parseFloat(getComputedStyle(el).columnGap) || 0);
    setActive(Math.max(0, Math.min(cards.length - 1, Math.round(el.scrollLeft / step))));
  }

  const dragging = !open && pull > 0;
  const height = open ? full : Math.min(pull, full);
  const card = cards[active];

  return (
    <>
      {!open && (
        <button type="button" className="sr-door" onClick={onOpen} aria-expanded={false}>
          Show accounts
        </button>
      )}
      <section className={"wallet" + (open ? " open" : "") + (dragging ? " dragging" : "")}
               style={{ height }} aria-label="Accounts" aria-hidden={!open && !dragging}>
        <div className="winner" ref={inner}>
          <div className="whead">
            <h2>Accounts</h2>
            {open && <button type="button" className="linkbtn" onClick={onClose}>Hide</button>}
          </div>
          {netWorth !== null && (
            <div className="wtotal">
              <span>Net worth</span>
              <b className="num">{inrExact(netWorth)}</b>
            </div>
          )}

          {/* The cards are no longer buttons, so the strip itself takes focus: arrow keys
              scroll it. */}
          <div className="wcards" ref={strip} onScroll={onStripScroll}
               tabIndex={open ? 0 : -1} role="region" aria-label="Account cards">
            {cards.map((c) => {
              return (
                <div key={c.id} className={"wcard " + c.kind + (c.kind === "split" && c.minor < 0 ? " owe" : "")}
                     role="group" aria-label={`${c.name}, ${c.caption}, ${fig(c)}`}>
                  <span className="wtop">
                    <span>
                      <span className="wname">{c.name}</span>
                      <span className="wkind">{c.caption}</span>
                    </span>
                    <span className="wchip" aria-hidden="true" />
                  </span>
                  <span />
                  <span>
                    <span className="wamt shown">{fig(c)}</span>
                    {c.foot && <span className="wfoot">{c.foot}</span>}
                  </span>
                </div>
              );
            })}
          </div>

          {cards.length > 1 && (
            <div className="wdots" aria-hidden="true">
              {cards.map((c, i) => <i key={c.id} className={i === active ? "on" : ""} />)}
            </div>
          )}

          {card && (
            <div className="wactions">
              {card.kind === "spend" && (
                <button type="button" className="btn slim" tabIndex={open ? 0 : -1}
                        onClick={() => actions.onCheck(card)}>Check the balance</button>
              )}
              {card.kind === "save" && (
                <>
                  <button type="button" className="btn water slim" tabIndex={open ? 0 : -1}
                          onClick={actions.onMove}>Move money to savings</button>
                  <button type="button" className="linkbtn" tabIndex={open ? 0 : -1}
                          onClick={actions.onMoneyIn}>Other money in</button>
                </>
              )}
              {card.kind === "split" && (
                <button type="button" className="btn slim" tabIndex={open ? 0 : -1}
                        onClick={() => actions.onCheck(card)}>Confirm the reading</button>
              )}
            </div>
          )}
        </div>
      </section>
    </>
  );
}
