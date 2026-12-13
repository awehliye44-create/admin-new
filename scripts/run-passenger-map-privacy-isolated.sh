#!/usr/bin/env bash
# Disposable Postgres for passenger_map_nearby_privacy_isolated.sql. Never production.
set -euo pipefail
REPO="$(cd "$(dirname "$0")/.." && pwd)"
PG_BIN="${PG_BIN:-/opt/homebrew/opt/postgresql@17/bin}"
PORT="${PRIVACY_NEARBY_PG_PORT:-55433}"
DATA="$(mktemp -d /tmp/onecab-privacy-nearby-XXXXXX)"

cleanup() {
  "$PG_BIN/pg_ctl" -D "$DATA" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$DATA"
}
trap cleanup EXIT

"$PG_BIN/initdb" -D "$DATA" -U postgres -A trust >/dev/null
"$PG_BIN/pg_ctl" -D "$DATA" -o "-p $PORT -k $DATA -c listen_addresses=''" -l "$DATA/server.log" -w start >/dev/null

"$PG_BIN/psql" -h "$DATA" -p "$PORT" -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -f "$REPO/supabase/tests/passenger_map_nearby_privacy_isolated.sql"
