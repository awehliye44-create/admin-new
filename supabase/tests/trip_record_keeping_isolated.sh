#!/usr/bin/env bash
# Trip History record keeping: 24-month retention, finished-record protection, correction log,
# account-deletion preservation and logged exports.
# Isolated local Postgres only; never connects to the Supabase project.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PG_BIN="${PG_BIN:-$(dirname "$(readlink -f "$(command -v initdb)")")}"
DATA="$(mktemp -d /tmp/trip-record-keeping-tests.XXXXXX)"
PORT="${PORT:-55461}"
RUN=()
if [ "$(id -u)" = 0 ]; then
  chown nobody "$DATA"
  RUN=(runuser -u nobody --)
fi
cleanup() {
  "${RUN[@]}" "$PG_BIN/pg_ctl" -D "$DATA/db" stop -m immediate >/dev/null 2>&1 || true
  rm -rf "$DATA"
}
trap cleanup EXIT
"${RUN[@]}" "$PG_BIN/initdb" -D "$DATA/db" -U postgres -A trust >/dev/null
"${RUN[@]}" "$PG_BIN/pg_ctl" -D "$DATA/db" -o "-p $PORT -k $DATA -h ''" -l "$DATA/pg.log" start >/dev/null
PSQL=("$PG_BIN/psql" -h "$DATA" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 -q)

# The two record-keeping migrations, in the order they were applied.
mapfile -t MIGRATIONS < <(grep -lE 'trip_record_retention_anchor|trip_record_correction_actor' "$HERE"/../migrations/*.sql | sort)
if [ "${#MIGRATIONS[@]}" -lt 2 ]; then
  echo "record-keeping migrations not found" >&2
  exit 1
fi

"${PSQL[@]}" -f "$HERE/trip_record_keeping_isolated.setup.sql"
"${PSQL[@]}" -f "$HERE/trip_record_keeping_isolated.before.sql"
for migration in "${MIGRATIONS[@]}"; do
  "${PSQL[@]}" -1 -f "$migration"
done
"${PSQL[@]}" -f "$HERE/trip_record_keeping_isolated.sql"
