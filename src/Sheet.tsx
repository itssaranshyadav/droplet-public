import { useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

/* Bottom sheet.
   ──────────────────────────────────────────────────────────────────────────
   Used for transaction detail, the Splitwise reading, settings, and the
   "why is this figure what it is" explainers that used to sit permanently in
   the layout as grey paragraphs.

   Three things a sheet has to get right on a phone, none of which a plain
   absolutely-positioned div gives you:

     * dismissal by dragging it down, which is the gesture people try first;
     * focus, which must move into the sheet and come back out to whatever
       opened it, and must not escape into the page behind;
     * the page behind must not scroll while it is open.

   Escape closes it too -- costs nothing, and the app is also used in a
   browser tab with a keyboard.

   Rendered through a portal onto <body>, not in place. In the tree it sat
   inside .scroller, and the tab bar -- a sibling of the scroller carrying
   backdrop-filter -- won the paint and the hit test over it despite a lower
   z-index, so the Save button on the Splitwise sheet was unreachable. A portal
   puts the sheet outside every ancestor that could clip or out-paint it, which
   is also the reason it cannot regress into the same bug from a new caller.  */

export default function Sheet({ title, subtitle, onClose, children, labelledBy }: {
  title?: string;
  subtitle?: ReactNode;
  onClose: () => void;
  children: ReactNode;
  labelledBy?: string;
}) {
  const sheet = useRef<HTMLDivElement>(null);
  const opener = useRef<Element | null>(null);
  const [drag, setDrag] = useState(0);

  useEffect(() => {
    opener.current = document.activeElement;
    const node = sheet.current;
    // Focus the panel itself rather than the first control: on a detail sheet
    // the first control is often the close affordance, and starting there
    // reads the wrong thing to a screen reader.
    node?.focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(); return; }
      if (e.key !== "Tab" || !node) return;
      const f = node.querySelectorAll<HTMLElement>(
        'a[href],button:not([disabled]),input:not([disabled]),select,textarea,[tabindex]:not([tabindex="-1"])',
      );
      if (f.length === 0) { e.preventDefault(); return; }
      const first = f[0], last = f[f.length - 1];
      if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
    };
    document.addEventListener("keydown", onKey);

    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    return () => {
      document.removeEventListener("keydown", onKey);
      document.body.style.overflow = prev;
      (opener.current as HTMLElement | null)?.focus?.();
    };
  }, [onClose]);

  /* Drag to dismiss. Two conditions, not one.

     It engages only when the sheet's own content is scrolled to the top, so a
     long detail sheet still scrolls normally.

     And it engages only once the gesture has proved itself vertical. The
     version before this read dy alone, so a horizontal swipe across the
     category carousel in the Add sheet -- which no thumb performs without some
     vertical wobble -- dragged the sheet down under the finger and dismissed it
     if the wobble reached 110px. The axis is decided once, on the first move
     that travels far enough to have a direction, and held for the rest of the
     gesture: deciding per-move lets a diagonal swipe flip between scrolling the
     row and dragging the sheet.

     `.chiprow` also sets touch-action: pan-x, which stops the browser's own
     scroller from fighting this, but touch-action cannot prevent a React
     handler from seeing the same touches -- so the lock has to live here too. */
  const start = useRef<{ x: number; y: number } | null>(null);
  const axis = useRef<null | "x" | "y">(null);
  function onTouchStart(e: React.TouchEvent) {
    axis.current = null;
    start.current = (sheet.current?.scrollTop ?? 0) <= 0
      ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
      : null;
  }
  function onTouchMove(e: React.TouchEvent) {
    if (start.current === null) return;
    const dx = e.touches[0].clientX - start.current.x;
    const dy = e.touches[0].clientY - start.current.y;
    if (axis.current === null) {
      // 8px, so a tap that trembles does not count as either direction.
      if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return;
      axis.current = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
    }
    if (axis.current === "x") return;
    setDrag(dy > 0 ? dy : 0);
  }
  function onTouchEnd() {
    if (drag > 110) onClose();
    setDrag(0);
    start.current = null;
    axis.current = null;
  }

  return createPortal(
    <>
      <button type="button" className="scrim" aria-label="Close" tabIndex={-1}
              aria-hidden="true" onClick={onClose} />
      <div
        ref={sheet}
        className="sheet"
        role="dialog"
        aria-modal="true"
        aria-label={labelledBy ? undefined : title}
        aria-labelledby={labelledBy}
        tabIndex={-1}
        style={drag > 0
          ? { transform: `translateY(${drag}px)`, animation: "none" }
          : undefined}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
      >
        <div className="inner">
          <div className="grab" aria-hidden="true" />
          {/* A visible way out, as the reference draws it. Dragging down, the scrim
              and Escape all still close the sheet; this is the one a screen reader
              or a keyboard can find. */}
          <div className="sheethead">
            {title ? <h2 className="sheettitle">{title}</h2> : <span />}
            <button type="button" className="sheetclose" onClick={onClose}>Done</button>
          </div>
          {title && subtitle && <p className="sheetsub">{subtitle}</p>}
          {children}
        </div>
      </div>
    </>,
    document.body,
  );
}
