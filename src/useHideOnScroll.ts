import { useEffect, useState, type RefObject } from "react";

/* Floating chrome that gets out of the way while you read.
   ──────────────────────────────────────────────────────────────────────────
   Scrolling down means reading, so the tab bar leaves; the first scroll back up, or
   reaching the top, brings it back. It reads the scroll position of the container
   (the page scrolls inside .scroller, not the document) and acts on how far it has
   moved since the last time it changed its mind, not on every event, so a slow
   scroll and a thumb that wobbles do not make it flicker.

   The position is clamped to the scrollable range first. iOS rubber-bands past both
   ends, and the bounce back from the bottom is a run of upward events that would
   otherwise summon the bar the instant you reach the last row. */

const STEP = 8;  // px of travel in one direction before it reacts
const TOP = 8;   // within this of the top it is always shown

export function useHideOnScroll(scroller: RefObject<HTMLElement>) {
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    let last = 0;
    const onScroll = () => {
      const max = Math.max(0, el.scrollHeight - el.clientHeight);
      const y = Math.min(Math.max(el.scrollTop, 0), max);
      const dy = y - last;
      if (y <= TOP) { setHidden(false); last = y; return; }
      if (dy > STEP) { setHidden(true); last = y; }
      else if (dy < -STEP) { setHidden(false); last = y; }
    };
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => el.removeEventListener("scroll", onScroll);
  }, [scroller]);

  return hidden;
}
