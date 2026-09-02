import { createClient } from "@supabase/supabase-js";

const url = import.meta.env.VITE_SUPABASE_URL;
const key = import.meta.env.VITE_SUPABASE_ANON_KEY;

if (!url || !key) {
  throw new Error(
    "VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY must be set. Copy .env.example to .env.local.",
  );
}

// The anon/publishable key is meant to ship in the bundle -- RLS is the security
// boundary, not this key. The service key must never appear in a VITE_* variable,
// because Vite inlines every one of them into the client bundle.
export const supabase = createClient(url, key, {
  auth: {
    persistSession: true, // session tokens only; Supabase stays the source of truth
    autoRefreshToken: true,
    detectSessionInUrl: true, // needed when the emailed link is used rather than the code
    flowType: "pkce",
  },
});
