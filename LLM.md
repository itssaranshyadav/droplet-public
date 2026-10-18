# Droplet — public implementation context

This copy contains the current application logic through migration 0042. It is single-user, single-account, INR, and a static PWA with Supabase/PostgreSQL as the source of truth. Public seed and preview fixtures are invented examples; no figures are a live balance or bill.

## Privacy boundary

Copy executable behavior, never production data. Keep real environment files, linked Supabase state, backups, exports, screenshots, deployment identities, and personal change histories outside this repository. Use independent synthetic examples for new tests and previews. The source project's history must never be merged or pushed here. Personal data backfills in migrations 0035 and 0037 are replaced with explicit settings in the synthetic seed.

## Accounting invariants

- Store money as bigint paise. Parse typed rupees exactly, reject excess precision, and validate monetary fields at the API boundary.
- Link columns decide whether an expense is committed. A category never decides it. Shortcut entries are discretionary, enforced by the database.
- Committed expenses never reduce weekly discretionary allowance a second time. Transfers never enter spending totals.
- amount_minor records account movement; my_share_minor records the user's expense. Friend-paid rows and settlement flags distinguish bank movement from shared debt.
- Use IST for all date boundaries. Direct database writes need an explicit +05:30 offset; the ingest endpoint also accepts naive IST by contract.
- The server's v_txn_feed.counts_spend is the canonical classification. Refunds net only against discretionary parents. Clients add already-classified rows.
- The allowance identity lives in v_goal_state. Drift sums elapsed weeks, including underspending, and never uses a maximum or resets weekly. Partial boundary weeks are prorated. Reconciliation never changes allowance.

## Current behavior

Today shows weekly allowance and commitments; Insights combines analytics, the transaction ledger, bank reconciliation, and Splitwise position. Position.tsx replaces the former PlanTab. The interface supports light/dark appearance, sheets, accessible touch targets, and larger text. Do not restore the removed landing projection as a headline figure.

Recurring debit rules auto-post. Scheduled one-offs post only when paid by hand. Commitment pots are ceilings drawn down by individual payments. A shared committed expense reserves the user's share while preserving the actual bank movement. Scheduled amount revisions, cancellation, and payment deletion maintain their linked commitment and baseline history through the database RPCs. Overdue planned items remain visible.

Income can follow a last-working-day schedule, with an optional expected time. balance_on projects bank position on a requested date using commitments, income still due, and the observed spending rate.

Splitwise position starts from a confirmed reading and includes later rows and correction/deletion adjustments. A reading absorbs everything the database already knew, including backdated rows. save_splitwise_reading parses the typed figure, re-reads the derivation, and stamps the reading with the server clock in one transaction. The phone supplies only the figure.

The ingest endpoint accepts the Shortcut token or a verified signed-in session, validates amounts and dates, and supports idempotency via request_id. Never put the service key in a VITE_ variable. Financial data is not cached in localStorage; session tokens are the exception.

## Validation and operation

Use npm ci and npm run build. Static suites: scripts/totals-test.mjs, occurred-at-offset-test.mjs, ingest-date-test.mjs, and reading-clock-test.mjs. Browser suites use preview.html with synthetic data; CI installs Chromium and runs a11y.mjs. session-test.mjs uses mocked sessions and defaults to the inert example project; set SUPABASE_PROJECT_REF to match a separate test environment if needed.

Run the SQL regression suite only on a disposable database rebuilt from the public migrations and seed. It rolls back its fixture changes. It remains manual; do not wire private database credentials into CI. ingest-test.mjs requires an explicit INGEST_URL and may insert rows into that test endpoint. restore-test.mjs requires private local backup CSVs; never commit them.

The existing SQL utilities are manual administrative operations, not migrations. Review their inputs and use only a disposable or explicitly intended database. Legacy PRD/build-order notes describe the earlier design; this file, current code, migrations, and regressions define the implementation.

The ingest Edge Function defaults to the synthetic `Demo bank` account. Set its `ACCOUNT_NAME` environment variable when choosing another account, and set `ALLOWED_ORIGINS` to a comma-separated list of your own app origins. `INGEST_TEST_ORIGIN` selects the origin exercised by the optional ingest integration test.
