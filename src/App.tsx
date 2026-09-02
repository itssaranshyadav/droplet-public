import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import type { Session } from "@supabase/supabase-js";
import { supabase } from "./supabase";
import Home from "./Home";

function Shell({ children }: { children: ReactNode }) {
  return (
    <main className="authwrap">
      <div className="authcard">{children}</div>
    </main>
  );
}

export default function App() {
  const [session, setSession] = useState<Session | null>(null);
  const [ready, setReady] = useState(false);
  const [unreachable, setUnreachable] = useState(false);

  useEffect(() => {
    let alive = true;
    const settle = (s: Session | null, offline = false) => {
      if (!alive) return;
      setSession(s);
      setUnreachable(offline);
      setReady(true);
    };

    // getSession() refreshes an expired access token before it resolves, so when the
    // auth server is unreachable it can reject -- or never settle at all. With no
    // catch and no deadline the app sat on "Loading…" permanently, which is exactly
    // what opening it underground a couple of hours after last use looked like.
    // Verified by scripts/session-test.mjs, which caught this: two of five scenarios
    // hung rather than landing anywhere.
    // 5s. Long enough that a slow-but-working refresh on a bad connection still wins,
    // short enough that an unreachable server does not become a stare. Settling early
    // on a slow network costs nothing permanent -- the stored session is untouched, so
    // reopening with signal restores it without typing anything.
    const deadline = setTimeout(() => settle(null, true), 5000);
    supabase.auth
      .getSession()
      .then(({ data }) => { clearTimeout(deadline); settle(data.session); })
      .catch(() => { clearTimeout(deadline); settle(null, true); });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, s) => {
      if (alive) setSession(s);
    });
    return () => { alive = false; clearTimeout(deadline); sub.subscription.unsubscribe(); };
  }, []);

  if (!ready) {
    // aria-busy so both loading states -- this one and Home's skeleton -- are
    // detectable the same way, by assistive tech and by scripts/session-test.mjs.
    return <Shell><p className="muted" aria-busy="true">Loading…</p></Shell>;
  }
  if (!session) return <SignIn unreachable={unreachable} />;
  return <Home email={session.user.email ?? ""} />;
}

function SignIn({ unreachable = false }: { unreachable?: boolean }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  // Password rather than magic link, deliberately. A magic link is owned by Safari:
  // tapping it signs you in *in Safari*, and the session never reaches the installed
  // Home Screen app. A typed code would fix that, but the code requires editing the
  // Magic Link email template, which the free plan only allows with custom SMTP.
  // Password auth sends no email at all, so there is no redirect to lose, no template
  // to edit, and no exposure to the free tier's auth email rate limit.
  async function signIn(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr(null);
    const { error } = await supabase.auth.signInWithPassword({
      email: email.trim(),
      password,
    });
    setBusy(false);
    if (error) setErr(error.message);
  }

  return (
    <Shell>
      <h1>Droplet</h1>
      <p className="tag">Sign in to see where you stand.</p>
      {/* Say why they are looking at this. A sign-in form is the right destination
          when a session cannot be restored, but offering it silently to someone with
          no connection invites them to type a password that cannot possibly work. */}
      {unreachable && (
        <p className="foot" style={{ margin: "0 0 18px 0" }}>
          Couldn&apos;t reach the server, so your session couldn&apos;t be restored.
          If you&apos;re offline, reconnect and reopen — you may not need to sign in
          again.
        </p>
      )}
      <form onSubmit={signIn}>
        <label className="label" htmlFor="email" style={{ marginTop: 0 }}>Email</label>
        <input
          id="email"
          className="input"
          type="email"
          inputMode="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
        <label className="label" htmlFor="password">Password</label>
        <input
          id="password"
          className="input"
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
        <button className="btn" disabled={busy || !email.trim() || !password}>
          {busy ? "Signing in…" : "Sign in"}
        </button>
      </form>
      {err && <p className="foot err" role="status">{err}</p>}
    </Shell>
  );
}
