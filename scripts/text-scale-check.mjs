// Larger-text survival, measured where the damage actually happens.
//
//   node scripts/text-scale-check.mjs http://localhost:5173
//
// scripts/a11y.mjs checks reflow at 200% by comparing the DOCUMENT's scrollWidth with the
// viewport, and that cannot see the failure that matters here: the page scrolls inside a fixed
// .scroller with overflow-x: hidden, so a figure that outgrows its row is not a scrollbar, it is
// silently missing its last digit. This asks the scroller (and any open sheet) directly, and
// checks every figure's own box against the viewport.
//
// Each screen is rendered at three root text sizes and two phone widths, in both themes. 100% is
// the baseline, 150% is a common accessibility setting, 200% is the WCAG 1.4.4 floor. Layout does
// not change between themes, so only light is walked at the larger sizes.
//
// Exits 1 on any failure. Not wired into CI: add it beside a11y.mjs if it should gate a push.

import { chromium } from "playwright";

const base = process.argv[2] ?? "http://localhost:5173";

const SCREENS = [
  ["today", "/preview.html?tab=today&data=full"],
  ["today-over", "/preview.html?tab=today&data=full&state=over"],
  ["insights", "/preview.html?tab=insights&data=full"],
  ["insights-split", "/preview.html?tab=insights&data=full&grain=split"],
  ["wallet", "/preview.html?tab=insights&data=full&wallet=open"],
  ["add-sheet", "/preview.html?tab=today&data=full&sheet=add"],
  ["settle-sheet", "/preview.html?tab=today&data=full&sheet=settle"],
  ["one-off-sheet", "/preview.html?tab=today&data=full&sheet=oneoff"],
  ["list-rows", "/preview.html?tab=today&data=full&sheet=lists"],
  ["move-sheet", "/preview.html?tab=insights&data=full&sheet=move"],
  ["bank-sheet", "/preview.html?tab=insights&data=full&state=bankgap&sheet=bank"],
];
const WIDTHS = [320, 390];
const SCALES = [100, 150, 200];

// Anything that carries an amount. A figure whose box leaves the viewport has lost digits.
const FIGURES = ".num, .wfig, .wamt, .tv, .av, .tamt, .cval, .v, .readout strong";

const browser = await chromium.launch();
let failures = 0;
let checked = 0;

for (const scheme of ["light", "dark"]) {
  for (const scale of SCALES) {
    if (scheme === "dark" && scale !== 100) continue;
    for (const width of WIDTHS) {
      for (const [name, path] of SCREENS) {
        const ctx = await browser.newContext({
          viewport: { width, height: 844 }, deviceScaleFactor: 1, isMobile: true, hasTouch: true,
          colorScheme: scheme,
        });
        const page = await ctx.newPage();
        await page.goto(base + path, { waitUntil: "networkidle" });
        if (scale !== 100) await page.addStyleTag({ content: `html { font-size: ${scale}% !important; }` });
        await page.waitForTimeout(name.endsWith("sheet") || name === "list-rows" ? 700 : 250);

        const problems = await page.evaluate((figures) => {
          const out = [];
          const vw = window.innerWidth;
          const containers = document.querySelectorAll(".scroller, .sheet, .sheet .inner");
          for (const c of containers) {
            if (c.scrollWidth > c.clientWidth + 1) {
              out.push(`${c.className.split(" ")[0]} has horizontal overflow (${c.scrollWidth}px in ${c.clientWidth}px)`);
            }
          }
          for (const el of document.querySelectorAll(figures)) {
            const r = el.getBoundingClientRect();
            if (r.width === 0 || r.height === 0) continue;
            // A wallet card is meant to sit off to the side until it is swiped to, so a
            // figure on one is measured against its own card, not the viewport [0043].
            const card = el.closest(".wcard");
            const box = card ? card.getBoundingClientRect() : { left: 0, right: vw };
            // Inside the visible box horizontally. (Vertical position is irrelevant: it scrolls.)
            if (r.right > box.right + 0.5 || r.left < box.left - 0.5) {
              out.push(`"${(el.textContent || "").trim().slice(0, 24)}" (${el.className || el.tagName}) spans ${Math.round(r.left)}..${Math.round(r.right)} in a ${vw}px viewport`);
            }
            // A nowrap figure wider than its own box has been cut by an ancestor's overflow.
            if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflow !== "visible") {
              out.push(`"${(el.textContent || "").trim().slice(0, 24)}" is clipped by its own box`);
            }
          }
          return [...new Set(out)];
        }, FIGURES);

        checked++;
        for (const p of problems) {
          failures++;
          console.log(`[${scheme}/${width}px/${scale}%/${name}] ${p}`);
        }
        await ctx.close();
      }
    }
  }
}

await browser.close();
console.log(`\n${checked} screen(s) checked, ${failures} problem(s)`);
process.exit(failures ? 1 : 0);
