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

# All fourteen tables. `assets` carries name and is_liability and is the parent of
# `asset_snapshots`: omit it and a restore leaves v_net_worth unreconstructable.
# `merchants` is referenced by transactions.merchant_id.
# `transaction_adjustments` is the log of edits and deletions made to rows already inside
# a Splitwise reading [0021, 0040]. Since 0040 it is the ONLY record that a deleted row
# ever existed, and the position is wrong without it: after a restore the reading survives
# but the changes made to the ledger since it do not.
TABLES=(
  accounts categories merchants transactions budgets assets asset_snapshots
  recurring_rules planned_transactions goals goal_changes balance_reconciliations
  committed_amount_changes transaction_adjustments
)

for t in "${TABLES[@]}"; do
  curl -sS --fail-with-body \
    -H "apikey: ${SERVICE_KEY}" \
    -H "Authorization: Bearer ${SERVICE_KEY}" \
    -H "Accept: text/csv" \
    "${SUPABASE_URL}/rest/v1/${t}?select=*" > "backups/${t}.csv"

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
