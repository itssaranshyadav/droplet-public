import { useState } from "react";
import Sheet from "./Sheet";
import { readTheme, setTheme, type ThemeChoice } from "./theme";

const THEMES: [ThemeChoice, string][] = [["system", "System"], ["light", "Light"], ["dark", "Dark"]];

/* What the avatar opens: who is signed in, how the app looks, and signing out.
   Its own file so the dev harness can render it without a session. */
export default function AccountSheet({ email, onClose, onSignOut }: {
  email: string;
  onClose: () => void;
  onSignOut: () => void;
}) {
  const [theme, setChoice] = useState<ThemeChoice>(readTheme);
  const choose = (t: ThemeChoice) => { setChoice(t); setTheme(t); };

  return (
    <Sheet title="Account" onClose={onClose}>
      <p className="label" id="appearance">Appearance</p>
      <div className="segmented" role="group" aria-labelledby="appearance">
        {THEMES.map(([id, label]) => (
          <button key={id} type="button" className={theme === id ? "on" : ""}
                  aria-pressed={theme === id} onClick={() => choose(id)}>
            {label}
          </button>
        ))}
      </div>

      <div className="panel" style={{ marginTop: 22 }}>
        <div className="row"><span className="rmain"><span className="k">Signed in</span></span>
          <span className="v">{email}</span></div>
      </div>
      <button className="btn quiet" style={{ marginTop: 18 }} onClick={onSignOut}>
        Sign out
      </button>
    </Sheet>
  );
}
