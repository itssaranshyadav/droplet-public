# Droplet — public implementation context

This copy contains the current application logic through migration 0050. It is single-user, INR, iOS-only (an iPhone Shortcut plus a Home Screen PWA), with Supabase/PostgreSQL as the source of truth. Public seed and preview fixtures are invented examples; no figure is a live balance, bill or payee.

## Privacy boundary

Copy executable behavior, never production data. Keep real environment files, linked Supabase state, backups, exports, screenshots, deployment identities, project refs, app origins and personal change histories outside this repository. Use independent synthetic examples for new tests and previews. The source project's history must never be merged or pushed here. Personal backfills in migrations (0035, 0037, 0045, 0047) are replaced with comments, and the synthetic seed carries example rows instead.

## Accounting invariants

- Store money as bigint paise. Parse typed rupees exactly, reject excess precision, and validate monetary fields at the API boundary.
- Link columns decide whether an expense is committed. A category never decides it. Shortcut entries are discretionary, enforced by the database.
- Committed spend is never part of a usual week. Transfers never enter spending totals.
- amount_minor records account movement; my_share_minor records the user's expense. Friend-paid rows and settlement flags distinguish bank movement from shared debt.
- Use IST for every date boundary. Direct database writes need an explicit +05:30 offset; the ingest endpoint also accepts naive IST by contract.
- v_txn_feed.counts_spend is the canonical classification. Refunds net only against discretionary parents. Clients add already-classified rows.
- The current week is never in its own forecast.

## Current behavior

**The weekly forecast [0043].** v_spend_forecast, one row: the usual week is a weighted average of complete weeks since forecast_settings.starts_on, each older week counting `decay` (0.70) as much as the one after it, quiet weeks included. Today shows what is left of it this week and a per-day limit: what was left that morning shared over the days still to come. start_fresh_forecast() restarts counting from this Monday and carries the current figure until one full week has been lived. Do not reimplement the forecast in the client.

**Accounts [0043].** accounts.role is `spending` or `savings`, one active row each; everything that needs "the" account finds it by role. transfer_to_savings writes two legs sharing a transfer_group_id; savings_money_in writes one credit. balance_on and balance_path [0044] project the spending account only.

**The goal is removed from the app [0043].** Its tables, views and the functions that move its baseline stay so history survives and the regression suite passes; nothing in src/ reads them.

**Screens.** Two tabs, Today and Insights. Balances live in a wallet above Insights that opens with a pull from the top. Insights leads with a card answering what the bank will hold on a chosen date, with a graph from balance_path. Theme is System, Light or Dark per device.

**Commitments.** Recurring debit rules auto-post at their own expected_time [0047]. Scheduled items and one-offs post only when paid by hand; repeating ones come from planned_series [0045], extended 90 days ahead daily, and can be stopped. add_committed_expense writes a one-off atomically [0046]. Pots are ceilings drawn down by payments. Scheduled amount revisions, cancellation and payment deletion keep their commitment consistent through database RPCs.

**Pay and log [0048].** The iPhone Shortcut "Pay" opens on a list from /ingest `{payees: true}`: GPay, Log, Log on Splitwise (a bill someone else paid: affects_balance false). GPay logs and opens Google Pay's home (`gpay://`), where the QR is scanned and the amount typed: a link carrying the amount to a person came back "UPI limit reached", and a whole QR with an amount appended failed its signature. Both Log entries take an optional `date` (YYYY-MM-DD, IST): today is now, an earlier day keeps now's time of day, a later day is refused. The old menu names (Scan QR, Without QR, Just log) are still accepted. `{lookup: true, who, qr}` returns the payee, a QR's own amount and the category menu with the payee's last category first. The log request takes `who` and `qr` and returns `open_url` (a `gpay://upi/pay?...` link, or `gpay://`) or a `message`. merchants.upi_id is the payee key and default_category_id what was learned. The row is written before the UPI PIN, so a cancelled payment leaves a row to delete. Build steps are in docs/ingest-contract.md.

**Moving a transaction to another day [0049].** Correct this entry has a Date field calling `change_transaction_date(id, date)` (security invoker). Only the IST day moves; the time of day is kept and capped at now on today. It refuses a future date, a date at or before the account's opening anchor (the row would drop out of the balance), a transfer leg, and a recurring-rule row (its date is the rule's occurrence, read by Income and balance_on). The week needs nothing: every week is computed from occurred_at, so the row counts toward the week it now falls in. The Splitwise position does not move (with a derived reading only created_at decides).

**Making an expense a one-off [0050].** The transaction sheet has an iOS-style One-off switch on any debit that is not a transfer, not posted by a recurring rule, and has a share above zero. It calls `set_one_off(txn, on)` (security invoker). On writes the planned row add_committed_expense would have (named from the note, merchant or category; dated the payment's IST day; amount = the share; posted) and links the payment; off unlinks it and deletes that planned row, refusing a repeating item, a pot, a row with another payment, or a committed-only category. Amount, date, share, bank and Splitwise never move; only counts_spend does, so the usual week changes. The Shortcut guard trigger now checks the link on insert only: what arrives is still discretionary, and reclassifying it is a later decision made in the app.

**Splitwise.** The position is a confirmed reading plus later rows and their edit/deletion adjustments. save_splitwise_reading parses the typed figure, re-reads the derivation and stamps the reading with the server clock in one transaction.

**Ingest.** Accepts the Shortcut token or a verified signed-in session, validates amounts and dates, supports idempotency via request_id, and answers CORS only for the origins in its ALLOWED_ORIGINS secret. Never put the service key in a VITE_ variable. Financial data is not cached in localStorage; session tokens and the theme choice are the exceptions.

## Validation and operation

Use npm ci and npm run build. Static suites: scripts/totals-test.mjs, occurred-at-offset-test.mjs, ingest-date-test.mjs and reading-clock-test.mjs. Browser suites use preview.html with synthetic data; CI installs Chromium and runs a11y.mjs. session-test.mjs uses mocked sessions and defaults to an inert example project; set SUPABASE_PROJECT_REF for a separate test environment.

Run the SQL regression suite (and supabase/tests/position-walk.sql) only on a disposable database rebuilt from the public migrations and seed. They roll back their fixture changes and stay manual; do not wire database credentials into CI. ingest-test.mjs requires INGEST_URL and INGEST_TOKEN for your own test endpoint and may insert rows there. restore-test.mjs requires private local backup CSVs; never commit them.

The SQL utilities in scripts/ are manual administrative operations from the goal era, not migrations; the goal is gone, so treat them as history. Legacy PRD and build-order notes describe the earlier design; this file, current code, migrations and the regression suite define the implementation.
