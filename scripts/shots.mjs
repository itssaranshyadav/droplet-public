// Screenshots the dev-only /preview.html harness at iPhone dimensions, so the UI can
// be reviewed without a session. Run the dev server first, then:
//
//   node scripts/shots.mjs http://localhost:5173 ./shots
//
// Caveats worth remembering when reading the output: -apple-system resolves to SF Pro
// only on Apple platforms, and env(safe-area-inset-*) is 0 off-device. Layout,
// proportion and colour transfer; exact glyphs and the home-indicator gap do not.

import { chromium } from "playwright";
import { mkdir } from "node:fs/promises";

const base = process.argv[2] ?? "http://localhost:5173";
const out = process.argv[3] ?? "./shots";

const shots = [
  ["today-sparse-light", "?tab=today", "light"],
  ["today-sparse-dark", "?tab=today", "dark"],
  ["today-full-light", "?tab=today&data=full", "light"],
  ["today-over-light", "?tab=today&data=full&state=over", "light"],
  ["today-final-light", "?tab=today&data=full&state=final", "light"],
  ["today-empty-light", "?tab=today&state=empty", "light"],
  ["insights-full-light", "?tab=insights&data=full", "light"],
  ["insights-late-light", "?tab=insights&data=late", "light"],
  ["insights-late-dark", "?tab=insights&data=late", "dark"],
  ["insights-month-light", "?tab=insights&data=late&grain=month", "light"],
  ["insights-sparse-light", "?tab=insights", "light"],
  ["plan-full-light", "?tab=plan&data=full", "light"],
  ["plan-full-dark", "?tab=plan&data=full", "dark"],
  ["plan-unchecked-light", "?tab=plan&data=full&state=unchecked", "light"],
  ["plan-bankgap-light", "?tab=plan&data=full&state=bankgap", "light"],
  ["add-sheet-light", "?tab=today&data=full&sheet=add", "light"],
  ["add-sheet-dark", "?tab=today&data=full&sheet=add", "dark"],
  ["settle-sheet-light", "?tab=today&data=full&sheet=settle", "light"],
];

await mkdir(out, { recursive: true });
const browser = await chromium.launch();

for (const [name, query, colorScheme] of shots) {
  const ctx = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme,
  });
  const page = await ctx.newPage();
  const errors = [];
  page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
  page.on("pageerror", (e) => errors.push(String(e)));
  await page.goto(`${base}/preview.html${query}`, { waitUntil: "networkidle" });
  // The scroller is fixed and the bars sit on top of it, so a full-page capture
  // would photograph one viewport with two floating bars over it. Unpinning both
  // and letting the document scroll is a capture-only change: nothing here ships.
  await page.addStyleTag({
    content: ".scroller { position: static !important; overflow: visible !important; height: auto !important; }"
      + ".app { height: auto !important; overflow: visible !important; }"
      + ".tabbar { position: static !important; } .navbar { display: none !important; }"
      + ".datehead { position: relative !important; top: auto !important; }",
  });
  await page.waitForTimeout(250);
  await page.screenshot({ path: `${out}/${name}.png`, fullPage: true });
  await ctx.close();
  console.log(`${name}${errors.length ? "  CONSOLE ERRORS: " + errors.join(" | ") : ""}`);
}

await browser.close();
