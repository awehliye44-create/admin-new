#!/usr/bin/env bash
# Isolated local Postgres only; never connects to the Supabase project.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PG_BIN="${PG_BIN:-$(dirname "$(readlink -f "$(command -v initdb)")")}"
DATA="$(mktemp -d /tmp/trip-licensing-register-tests.XXXXXX)"
PORT="${PORT:-55458}"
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
python3 - "$HERE" "$DATA/functions.sql" <<'PY'
from pathlib import Path
import re, sys
here = Path(sys.argv[1])
main = (here.parent / 'migrations/20261216234931_ac0aa8cb-1ade-4e14-b05d-479d30eb7085.sql').read_text()
service = (here.parent / 'migrations/20261216235033_1c17d110-b9dc-46d8-afb4-20c1d8c5d494.sql').read_text()
names = [
    'trip_licensing_record_is_terminal',
    'capture_trip_licensing_snapshot',
    'protect_terminal_trip_licensing_snapshot',
    'enforce_trip_booking_retention',
]
parts = []
for name in names:
    match = re.search(rf'CREATE OR REPLACE FUNCTION public\.{name}\(.*?AS (\$[a-zA-Z_]*\$).*?\1;', main, re.S)
    if not match:
        raise RuntimeError(f'{name} missing from migration')
    parts.append(match.group(0))
for match in re.finditer(r'CREATE TRIGGER tr_(?:capture_trip_licensing_snapshot|protect_terminal_trip_licensing_snapshot|enforce_trip_booking_retention).*?;', main, re.S):
    parts.append(match.group(0))
parts.append(service)
Path(sys.argv[2]).write_text('\n\n'.join(parts) + '\n')
PY
"${PSQL[@]}" -f "$HERE/trip_licensing_register_isolated.setup.sql"
"${PSQL[@]}" -f "$DATA/functions.sql"
"${PSQL[@]}" -f "$HERE/trip_licensing_register_isolated.sql"
"${PSQL[@]}" -f "$HERE/trip_licensing_verification_correction.sql"
echo TRIP_LICENSING_REGISTER_TESTS_PASSED
