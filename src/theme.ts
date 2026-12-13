// Light, dark, or whatever the phone says [8 Nov 2026].
//
// The choice is a display preference, not financial data, so it lives in this
// device's localStorage -- the one thing the app keeps there. The resolved theme is
// always written to <html data-theme>, and the CSS reads only that: one set of dark
// tokens, no second copy inside a media query. index.html sets it before first paint
// with the same rule, so a dark phone never flashes white; this module keeps it right
// afterwards, including when the phone itself switches while the choice is System.

export type ThemeChoice = "system" | "light" | "dark";

const KEY = "droplet_theme";
const GROUND = { light: "#FFFFFF", dark: "#000000" } as const;
const media = window.matchMedia("(prefers-color-scheme: dark)");

export function readTheme(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    if (v === "light" || v === "dark") return v;
  } catch { /* private mode or blocked storage: follow the phone */ }
  return "system";
}

function apply(choice: ThemeChoice) {
  const resolved = choice === "system" ? (media.matches ? "dark" : "light") : choice;
  document.documentElement.dataset.theme = resolved;
  // The status bar follows the page. With a fixed choice both metas carry that
  // ground; on System each keeps the one its media query describes.
  for (const m of document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]')) {
    const own = (m.media ?? "").includes("dark") ? GROUND.dark : GROUND.light;
    m.content = choice === "system" ? own : GROUND[resolved];
  }
}

export function setTheme(choice: ThemeChoice) {
  try {
    if (choice === "system") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, choice);
  } catch { /* the choice still applies for this session */ }
  apply(choice);
}

media.addEventListener("change", () => apply(readTheme()));
apply(readTheme());
