#!/usr/bin/env bash
# Weekly CSV export to a private repo. This is the only copy of the data that Supabase
# is not holding: the free tier has no downloadable backups and no point-in-time
# recovery, so an untested backup here is not a backup.
#
# Overwrites rather than appends — git history IS the versioning, and appending would
# make every diff unreadable.
set -euo pipefail

: "${SUPABASE_URL:?}" "${SERVICE_KEY:?}"
mkdir -p backups

# All sixteen tables. `assets` carries name and is_liability and is the parent of
# `asset_snapshots`: omit it and a restore leaves v_net_worth unreconstructable.
# `merchants` is referenced by transactions.merchant_id.
# `transaction_adjustments` is the log of edits and deletions made to rows already inside
# a Splitwise reading [0021, 0040]. Since 0040 it is the ONLY record that a deleted row
# ever existed, and the position is wrong without it: after a restore the reading survives
# but the changes made to the ledger since it do not.
# `forecast_settings` is one row [0043], but it decides which weeks the usual week is
# averaged over and holds the figure carried across a "Start fresh": restore without it
# and the forecast silently goes back to counting from its first Monday.
TABLES=(
  accounts categories merchants transactions budgets assets asset_snapshots
  recurring_rules planned_series planned_transactions goals goal_changes balance_reconciliations
  committed_amount_changes transaction_adjustments forecast_settings
)

# PostgREST returns at most max_rows (1000 by default) per request and says nothing when
# it cuts a table short, so a bigger table was backed up truncated with no error. Page
# with Range headers, keep the CSV header once, and stop when a page comes back short.
PAGE=1000
fetch_page() {  # $1 table, $2 first row, $3 last row
  # Paging needs a stable order. Two tables are keyed on a pair of columns, not an id.
  local ord=id
  case "$1" in
    asset_snapshots) ord=asset_id,as_of ;;
    budgets)         ord=category_id,period_month ;;
  esac
  curl -sS --fail-with-body \
    -H "apikey: ${SERVICE_KEY}" -H "Authorization: Bearer ${SERVICE_KEY}" \
    -H "Accept: text/csv" -H "Range-Unit: items" -H "Range: $2-$3" \
    "${SUPABASE_URL}/rest/v1/$1?select=*&order=${ord}"
}

for t in "${TABLES[@]}"; do
  : > "backups/${t}.csv"
  from=0
  while :; do
    page="$(fetch_page "$t" "$from" "$((from + PAGE - 1))")"
    if [ "$from" -eq 0 ]; then
      printf '%s\n' "$page" >> "backups/${t}.csv"
    else
      printf '%s\n' "$page" | tail -n +2 >> "backups/${t}.csv"
    fi
    rows=$(printf '%s\n' "$page" | tail -n +2 | grep -c . || true)
    [ "$rows" -lt "$PAGE" ] && break
    from=$((from + PAGE))
  done

  # Catches a zero-byte file only, and deliberately so. Several of these tables are
  # legitimately empty -- budgets, merchants, balance_reconciliations -- and PostgREST
  # returns a bare CRLF for an empty result, not a header row. Rejecting header-only
  # output would fail every run. A genuinely broken request is caught upstream by
  # curl's --fail-with-body under `set -e`, which is what makes this weak check
  # sufficient rather than merely lenient.
  if [ "$(wc -l < "backups/${t}.csv")" -lt 1 ]; then
    echo "ERROR: backups/${t}.csv is empty" >&2; exit 1
  fi
  echo "  ${t}: $(( $(wc -l < "backups/${t}.csv") - 1 )) rows"
done

# Scheduler liveness. pg_cron does not retry a skipped run and a paused project stops
# it with no alert. If this file stops changing week to week, the auto-poster is dead
# and committed outflows have silently stopped posting.
curl -sS --fail-with-body \
  -H "apikey: ${SERVICE_KEY}" -H "Authorization: Bearer ${SERVICE_KEY}" \
  -H "Accept: text/csv" \
  "${SUPABASE_URL}/rest/v1/rpc/cron_health" -X POST -H "Content-Type: application/json" -d '{}' \
  > backups/_cron_health.csv || echo "WARN: cron health unavailable" >&2
