#!/usr/bin/env bash
# Isolated local Postgres only; never connects to the Supabase project.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
PG_BIN="${PG_BIN:-$(dirname "$(command -v initdb)")}"
DATA="$(mktemp -d /tmp/admin-document-tests.XXXXXX)"
PORT="${PORT:-55441}"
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
here=Path(sys.argv[1]); migrations=here.parent/'migrations'
def extract(file, name):
    text=(migrations/file).read_text()
    match=re.search(r'CREATE OR REPLACE FUNCTION public\.'+name+r'\(.*?AS (\$[a-zA-Z_]*\$).*?\1;',text,re.S)
    if not match: raise RuntimeError(name+' missing')
    return match.group(0)
out=extract('20270305290000_admin_vehicle_remove_and_document_target.sql','admin_submit_driver_document')
out+='\n'+extract('20270307120000_document_inplace_overwrite_and_one_current_type.sql','trg_documents_demote_current_before')
out+='\n'+extract('20270305290000_admin_vehicle_remove_and_document_target.sql','trg_documents_stamp_vehicle_id')
out+='\nCREATE TRIGGER current_guard BEFORE INSERT OR UPDATE OF driver_id, document_type, is_current ON documents FOR EACH ROW EXECUTE FUNCTION trg_documents_demote_current_before();'
out+='\nCREATE TRIGGER vehicle_stamp BEFORE INSERT ON documents FOR EACH ROW EXECUTE FUNCTION trg_documents_stamp_vehicle_id();'
Path(sys.argv[2]).write_text(out)
PY
"${PSQL[@]}" -f "$HERE/admin_document_replacement_isolated.setup.sql"
"${PSQL[@]}" -f "$DATA/functions.sql"
# Reproduce the original failure before applying the actual correction.
"${PSQL[@]}" <<'SQL'
SELECT public.test_reset();
SELECT public.test_upload('baseline.pdf');
UPDATE documents SET status='rejected';
DO $$ BEGIN
 BEGIN
  PERFORM public.test_upload('baseline-replace.pdf');
  RAISE EXCEPTION 'Expected original DOCUMENT_CURRENT_EXISTS failure';
 EXCEPTION WHEN unique_violation THEN
  PERFORM public.test_assert(SQLERRM LIKE '%DOCUMENT_CURRENT_EXISTS%','original rejected replacement failure reproduced');
 END;
END $$;
SQL
"${PSQL[@]}" -f "$HERE/../migrations/20261205084355_57f4a31c-ef61-4775-b714-38f50716421a.sql"
"${PSQL[@]}" -f "$HERE/../migrations/20261205084651_241b05e2-c12d-48b9-b4b7-eecbb0cca5a5.sql"
"${PSQL[@]}" -f "$HERE/admin_document_replacement_isolated.sql"
echo ADMIN_DOCUMENT_REPLACEMENT_TESTS_PASSED