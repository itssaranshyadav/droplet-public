// Accessibility audit across every screen and both themes.
//
//   node scripts/a11y.mjs http://localhost:5173
//
// Two passes, because they catch different things:
//
//   axe-core   the standards audit -- contrast, names, roles, structure. Runs against
//              WCAG 2.1 A and AA.
//   own checks touch-target size and text-scaling survival, which axe deliberately
//              does not assert: target size is WCAG 2.2 AAA at 44px, and reflow at
//              200% needs a viewport change axe cannot make for itself.

import { chromium } from "playwright";
import { readFileSync } from "node:fs";

const base = process.argv[2] ?? "http://localhost:5173";
const axe = readFileSync("node_modules/axe-core/axe.min.js", "utf8");

const SCREENS = [
  ["today", "/preview.html?tab=today&data=full"],
  ["today-over", "/preview.html?tab=today&data=full&state=over"],
  ["today-fresh", "/preview.html?tab=today&data=full&state=fresh"],
  ["today-sparse", "/preview.html?tab=today"],
  // The ledger is the tail of this same route, so "insights" covers both the
  // summaries and the transaction list beneath them.
  ["insights", "/preview.html?tab=insights&data=full"],
  ["insights-month", "/preview.html?tab=insights&data=full&grain=month"],
  ["insights-split", "/preview.html?tab=insights&data=full&grain=split"],
  ["insights-sparse", "/preview.html?tab=insights"],
  // The wallet open, so its cards, dots, net worth line and actions are audited too.
  ["wallet", "/preview.html?tab=insights&data=full&wallet=open"],
  ["wallet-unchecked", "/preview.html?tab=insights&data=full&state=unchecked&wallet=open"],
  ["add-sheet", "/preview.html?tab=today&data=full&sheet=add"],
  ["settle-sheet", "/preview.html?tab=today&data=full&sheet=settle"],
  // The row Commitments and Income are both lists of. Neither sheet can render in
  // this harness -- both read the database on open -- so the row is fixtured instead,
  // with the longest strings either of them produces [17 Sep 2026].
  ["list-rows", "/preview.html?tab=today&data=full&sheet=lists"],
  // The one-off form, including the split field and its share input [18 Sep 2026].
  ["one-off-sheet", "/preview.html?tab=today&data=full&sheet=oneoff"],
  ["move-sheet", "/preview.html?tab=insights&data=full&sheet=move"],
  ["money-in-sheet", "/preview.html?tab=insights&data=full&sheet=moneyin"],
  ["fresh-sheet", "/preview.html?tab=insights&data=full&sheet=fresh"],
  ["bank-sheet", "/preview.html?tab=insights&data=full&state=bankgap&sheet=bank"],
  ["splitwise-sheet", "/preview.html?tab=insights&data=full&sheet=splitwise"],
  // The avatar's sheet, with the System / Light / Dark choice [8 Nov 2026].
  ["account-sheet", "/preview.html?tab=today&data=full&sheet=account"],
  ["sign-in", "/"],
];

const browser = await chromium.launch();
let violations = 0, targetFails = 0;

for (const scheme of ["light", "dark"]) {
  for (const [name, path] of SCREENS) {
    const ctx = await browser.newContext({
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2, isMobile: true, hasTouch: true, colorScheme: scheme,
    });
    const page = await ctx.newPage();
    await page.goto(base + path, { waitUntil: "networkidle" });
    await page.waitForTimeout(250);
    await page.addScriptTag({ content: axe });

    const res = await page.evaluate(async () =>
      await window.axe.run(document, {
        runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
      }),
    );

    for (const v of res.violations) {
      violations++;
      console.log(`[${scheme}/${name}] ${v.impact?.toUpperCase()}  ${v.id}: ${v.help}`);
      for (const n of v.nodes.slice(0, 3)) {
        console.log(`    ${n.target.join(" ")}`);
        const msg = (n.any[0]?.message || n.all[0]?.message || "").split("\n")[0];
        if (msg) console.log(`      ${msg}`);
      }
    }

    // Touch targets. 44x44 is Apple's floor and WCAG 2.2's AAA target-size threshold;
    // anything interactive below it is hard to hit on a phone held one-handed.
    const small = await page.evaluate(() => {
      const sel = "button, a, input, select, textarea, [role=button]";
      return [...document.querySelectorAll(sel)]
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            tag: el.tagName.toLowerCase(),
            label: (el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 28),
            w: Math.round(r.width), h: Math.round(r.height),
          };
        })
        .filter((e) => e.w > 0 && (e.w < 44 || e.h < 44));
    });
    for (const s of small) {
      targetFails++;
      console.log(`[${scheme}/${name}] TARGET  ${s.tag} "${s.label}" is ${s.w}x${s.h}, under 44x44`);
    }

    await ctx.close();
  }
}

// Reflow at 200% text. WCAG 1.4.4 requires content to survive it without loss.
const ctx = await browser.newContext({
  viewport: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true,
});
const page = await ctx.newPage();
await page.goto(base + "/preview.html?tab=insights&data=full", { waitUntil: "networkidle" });
await page.addStyleTag({ content: "html { font-size: 200% !important; }" });
await page.waitForTimeout(250);
const overflow = await page.evaluate(() => ({
  horizontal: document.documentElement.scrollWidth > window.innerWidth + 1,
  scrollWidth: document.documentElement.scrollWidth,
  viewport: window.innerWidth,
}));
console.log(`\n[reflow 200%] horizontal overflow: ${overflow.horizontal ? "YES — " + overflow.scrollWidth + "px in a " + overflow.viewport + "px viewport" : "none"}`);
await ctx.close();

await browser.close();
console.log(`\n${violations} axe violation(s), ${targetFails} undersized target(s)`);
