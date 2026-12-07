#!/usr/bin/env bash
# Snapshot the production Edge function inventory (Management API) into
# public.ops_edge_function_inventory so ops_detect_edge_bulk_deploy can run in-database.
#
#   scripts/edge-inventory-snapshot.sh [--source <label>] [--json-out <file>]
#
# Requires: supabase CLI logged in (~/.supabase/access-token), python3, curl.
# Never mutates deployments. Prints the snapshot id.
set -euo pipefail

PROJECT_REF="${SUPABASE_PROJECT_REF:-thazislrdkjpvvghtvzo}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SOURCE="manual"
JSON_OUT=""
while [ $# -gt 0 ]; do
  case "$1" in
    --source) SOURCE="$2"; shift 2 ;;
    --json-out) JSON_OUT="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

TOKEN="${SUPABASE_ACCESS_TOKEN:-$(cat "$HOME/.supabase/access-token")}"
TMP="$(mktemp -t edge-inventory.XXXXXX)"
trap 'rm -f "$TMP" "$TMP.sql"' EXIT
curl -fsS -H "Authorization: Bearer $TOKEN" \
  "https://api.supabase.com/v1/projects/$PROJECT_REF/functions" > "$TMP"
[ -n "$JSON_OUT" ] && cp "$TMP" "$JSON_OUT"

SNAPSHOT_ID="$(python3 -c 'import uuid; print(uuid.uuid4())')"
python3 - "$TMP" "$SNAPSHOT_ID" "$SOURCE" > "$TMP.sql" <<'PY'
import json, sys, datetime
fns = json.load(open(sys.argv[1]))
sid, source = sys.argv[2], sys.argv[3]
def q(v):
    if v is None: return "NULL"
    if isinstance(v, bool): return "true" if v else "false"
    if isinstance(v, (int, float)): return str(v)
    return "'" + str(v).replace("'", "''") + "'"
def ts(ms):
    if ms is None: return "NULL"
    return "'" + datetime.datetime.fromtimestamp(ms / 1000, datetime.timezone.utc).isoformat() + "'"
rows = []
for f in fns:
    rows.append("(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)" % (
        q(sid), q(source), q(f["slug"]), q(f.get("id")), q(f.get("version")), q(f.get("verify_jwt")),
        q(f.get("ezbr_sha256")), q(f.get("entrypoint_path")), ts(f.get("updated_at")), ts(f.get("created_at"))))
print("INSERT INTO public.ops_edge_function_inventory (snapshot_id, source, slug, function_id, version, verify_jwt, ezbr_sha256, entrypoint_path, provider_updated_at, provider_created_at) VALUES\n" + ",\n".join(rows) + ";")
print("SELECT %s::text AS snapshot_id, count(*) AS functions FROM public.ops_edge_function_inventory WHERE snapshot_id = %s;" % (q(sid), q(sid)))
PY

if [ "${EDGE_SNAPSHOT_VIA_API:-0}" = "1" ]; then
  # CI / scheduled mode: Management API database query (same transport the CLI uses), no project link needed.
  python3 - "$TMP.sql" <<'PY' > "$TMP.body"
import json, sys; print(json.dumps({"query": open(sys.argv[1]).read()}))
PY
  curl -fsS -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    "https://api.supabase.com/v1/projects/$PROJECT_REF/database/query" --data-binary @"$TMP.body" >/dev/null
  rm -f "$TMP.body"
else
  supabase db query --linked --workdir "$ROOT" -f "$TMP.sql" >/dev/null
fi
echo "$SNAPSHOT_ID"
