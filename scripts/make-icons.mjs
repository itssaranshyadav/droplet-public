// Regenerates the Home Screen icons.
//
//   node scripts/make-icons.mjs [outdir]
//
// A white rupee in liquid glass on black [16 Dec 2026]: a translucent body,
// light gathered along every edge, a crisp lip on the upper left, a glossy
// band across the top and a soft glow thrown on the ground. Until then it was
// a flat white rupee on black; colour and glyph are unchanged. Three sizes: 180 is the apple-touch-icon and the only
// one iOS reads for the Home Screen; 192 and 512 are what the manifest offers
// Android and the install prompts.
//
// Three things about the output that are deliberate:
//
//   * Opaque and square, with no rounded corners. iOS composites a transparent
//     icon onto black and then applies its own corner mask, so an icon that
//     arrives pre-rounded gets rounded twice and shows white wedges.
//   * The glyph is fitted to the middle 58%. Android's maskable crop can take
//     20% off every edge, which is why the manifest can declare one file
//     "any maskable" rather than shipping a padded second copy.
//   * It is fitted and centred on its INK, via measureText's
//     actualBoundingBox* metrics. Two easier things were tried and both are
//     wrong: text-anchor="middle" centres the ADVANCE box, and U+20B9 has
//     lopsided side bearings, so the glyph sat left of centre; and SVG
//     getBBox() on a <text> returns the EM box including leading, so fitting to
//     it produced a glyph noticeably smaller than asked for and sitting high.
//
// The font is only needed here, at generation time; the PNG is baked. But the
// glyph must actually resolve when you run this -- a font with no U+20B9 draws
// a tofu box, and a tofu box has a perfectly plausible ink box, so the fit and
// the centring both succeed and you ship a white rectangle. The pixel scan at
// the end is the guard: it re-measures the rendered PNG and fails loudly if the
// ink is off-centre or square enough to be tofu.

import { chromium } from "playwright";
import { mkdir, writeFile } from "node:fs/promises";

const out = process.argv[2] ?? "public";
await mkdir(out, { recursive: true });

const GLYPH = "₹";
const FONTS = '"Segoe UI", -apple-system, "Helvetica Neue", Arial, sans-serif';
const WEIGHT = 600;
const FILL = 0.58;          // ink occupies this fraction of the canvas
const SIZES = [180, 192, 512];

const b = await chromium.launch();
const ctx = await b.newContext({ viewport: { width: 640, height: 640 } });
const page = await ctx.newPage();
await page.setContent("<canvas id=c></canvas>");

const results = await page.evaluate(
  async ({ glyph, fonts, weight, fill, sizes }) => {
    const draw = (size) => {
      const layer = () => {
        const c = document.createElement("canvas");
        c.width = c.height = size;
        return [c, c.getContext("2d")];
      };
      const s = size / 512; // every offset and blur below is drawn for 512

      // The glyph as a plain white mask. Everything glassy is built from it.
      const [mc, mg] = layer();

      // Measure at a reference size, then scale linearly to the size that makes
      // the larger ink dimension equal fill * size.
      const REF = 100;
      mg.font = `${weight} ${REF}px ${fonts}`;
      const m0 = mg.measureText(glyph);
      const w0 = m0.actualBoundingBoxLeft + m0.actualBoundingBoxRight;
      const h0 = m0.actualBoundingBoxAscent + m0.actualBoundingBoxDescent;
      const px = (fill * size) / (Math.max(w0, h0) / REF);

      mg.font = `${weight} ${px}px ${fonts}`;
      const m = mg.measureText(glyph);
      // Ink spans x-left .. x+right and y-ascent .. y+descent, so put its
      // midpoint on the canvas midpoint.
      const x = size / 2 - (m.actualBoundingBoxRight - m.actualBoundingBoxLeft) / 2;
      const y = size / 2 + (m.actualBoundingBoxAscent - m.actualBoundingBoxDescent) / 2;
      const top = y - m.actualBoundingBoxAscent;
      const bottom = y + m.actualBoundingBoxDescent;
      mg.fillStyle = "#FFFFFF";
      mg.fillText(glyph, x, y);

      // The glyph's edge, offset by (dx, dy), kept only inside the glyph and
      // blurred: a rim of light or shade on the side the offset points away from.
      const rim = (dx, dy, blur, colour) => {
        const [hc, hg] = layer();
        hg.fillStyle = colour;
        hg.fillRect(0, 0, size, size);
        hg.globalCompositeOperation = "destination-out";
        hg.drawImage(mc, dx * s, dy * s);
        const [rc, rg] = layer();
        rg.filter = `blur(${blur * s}px)`;
        rg.drawImage(hc, 0, 0);
        rg.filter = "none";
        rg.globalCompositeOperation = "destination-in";
        rg.drawImage(mc, 0, 0);
        return rc;
      };

      const [cv, g] = layer();

      // Ground: still black, lifted just enough in the middle for glass to have
      // something to sit on.
      const bg = g.createRadialGradient(size / 2, size * 0.42, 0, size / 2, size / 2, size * 0.72);
      bg.addColorStop(0, "#161616");
      bg.addColorStop(1, "#000000");
      g.fillStyle = bg;
      g.fillRect(0, 0, size, size);

      // Light the glass throws onto the ground below it.
      g.filter = `blur(${28 * s}px)`;
      g.globalAlpha = 0.3;
      g.drawImage(mc, 0, 14 * s);
      g.filter = "none";
      g.globalAlpha = 1;

      // Body: translucent white, frostier at the top, clearer at the bottom.
      const [bc, bgc] = layer();
      bgc.drawImage(mc, 0, 0);
      bgc.globalCompositeOperation = "source-in";
      const body = bgc.createLinearGradient(0, top, 0, bottom);
      body.addColorStop(0, "rgba(255,255,255,0.94)");
      body.addColorStop(0.5, "rgba(240,244,250,0.74)");
      body.addColorStop(1, "rgba(226,232,242,0.62)");
      bgc.fillStyle = body;
      bgc.fillRect(0, 0, size, size);
      bgc.globalCompositeOperation = "source-atop";

      // Volume: a soft shade pooled toward the lower right.
      bgc.globalAlpha = 0.28;
      bgc.drawImage(rim(-12, -14, 16, "#000000"), 0, 0);
      // Refraction: light gathering along every edge, as in thick glass.
      bgc.globalAlpha = 0.9;
      bgc.drawImage(rim(0, 0, 7, "#FFFFFF"), 0, 0);
      // A crisp lip on the upper-left edges where the light comes from.
      bgc.globalAlpha = 1;
      bgc.drawImage(rim(4, 5, 1.2, "#FFFFFF"), 0, 0);

      // Specular sheen: a glossy band across the upper half, hard-edged
      // below like a reflection on a curved surface.
      const sheen = bgc.createLinearGradient(x, top, x + px * 0.45, top + px * 0.6);
      sheen.addColorStop(0, "rgba(255,255,255,0.65)");
      sheen.addColorStop(0.5, "rgba(255,255,255,0.22)");
      sheen.addColorStop(0.51, "rgba(255,255,255,0)");
      sheen.addColorStop(1, "rgba(255,255,255,0)");
      bgc.fillStyle = sheen;
      bgc.fillRect(0, 0, size, size);

      g.drawImage(bc, 0, 0);

      // Re-measure from pixels. This is the only check that can tell a real
      // glyph from tofu, and a correct transform from a plausible one. It reads
      // the mask: the glass's glow is meant to spill past the glyph.
      const d = mg.getImageData(0, 0, size, size).data;
      let x0 = size, y0 = size, x1 = -1, y1 = -1;
      for (let py = 0; py < size; py++) {
        for (let pxi = 0; pxi < size; pxi++) {
          if (d[(py * size + pxi) * 4] > 40) {
            if (pxi < x0) x0 = pxi;
            if (pxi > x1) x1 = pxi;
            if (py < y0) y0 = py;
            if (py > y1) y1 = py;
          }
        }
      }
      return {
        size,
        data: cv.toDataURL("image/png"),
        ink: { w: x1 - x0 + 1, h: y1 - y0 + 1 },
        centre: { x: (x0 + x1 + 1) / 2, y: (y0 + y1 + 1) / 2 },
      };
    };
    await document.fonts.ready;
    return sizes.map(draw);
  },
  { glyph: GLYPH, fonts: FONTS, weight: WEIGHT, fill: FILL, sizes: SIZES },
);

let bad = 0;
for (const r of results) {
  const offX = Math.abs(r.centre.x - r.size / 2);
  const offY = Math.abs(r.centre.y - r.size / 2);
  const frac = Math.max(r.ink.w, r.ink.h) / r.size;
  const aspect = r.ink.w / r.ink.h;

  // Tolerances: within half a percent of centre, within two points of the
  // requested fill, and not square -- the rupee is markedly taller than wide,
  // so an aspect near 1 means a tofu box got rendered and measured happily.
  const off = offX > r.size * 0.005 || offY > r.size * 0.005;
  const size = Math.abs(frac - FILL) > 0.02;
  const tofu = aspect > 0.85;
  if (off || size || tofu) bad++;

  await writeFile(
    `${out}/icon-${r.size}.png`,
    Buffer.from(r.data.split(",")[1], "base64"),
  );
  console.log(
    `icon-${r.size}.png  ink ${r.ink.w}x${r.ink.h}` +
      `  fill ${(frac * 100).toFixed(1)}%${size ? " OFF" : ""}` +
      `  offset ${offX.toFixed(1)},${offY.toFixed(1)}${off ? " OFF-CENTRE" : ""}` +
      `  aspect ${aspect.toFixed(2)}${tofu ? "  TOFU?" : ""}`,
  );
}

await ctx.close();
await b.close();
if (bad) {
  console.error(`\n${bad} icon(s) failed the pixel check — do not commit these.`);
  process.exit(1);
}
console.log("\nall icons centred on their ink and the right size.");
