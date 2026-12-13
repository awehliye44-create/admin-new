#!/usr/bin/env bash
# Isolated local Postgres only; never connects to the Supabase project.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PG_BIN="${PG_BIN:-$(dirname "$(command -v initdb)")}"
DATA="$(mktemp -d /tmp/region-deletion-tests.XXXXXX)"
PORT="${PORT:-55442}"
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
python3 - "$HERE" "$DATA/function.sql" <<'PY'
from pathlib import Path
import re, sys
here = Path(sys.argv[1])
sql = (here.parent / 'migrations/20261213083005_43f56826-6d4b-4304-9646-4d9002bf1e4e.sql').read_text()
match = re.search(r'CREATE OR REPLACE FUNCTION public\.admin_delete_region\(.*?AS (\$[a-zA-Z_]*\$).*?\1;', sql, re.S)
if not match:
    raise RuntimeError('admin_delete_region missing from migration')
Path(sys.argv[2]).write_text(match.group(0) + '\n')
PY
"${PSQL[@]}" -f "$HERE/region_deletion_isolated.setup.sql"
"${PSQL[@]}" -f "$DATA/function.sql"
"${PSQL[@]}" -f "$HERE/region_deletion_isolated.sql"
echo REGION_DELETION_TESTS_PASSED
