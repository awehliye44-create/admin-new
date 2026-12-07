#!/usr/bin/env bash
# Mirror scripts/edge-function-inventory.json classes into public.ops_edge_inventory_class so
# ops_detect_edge_bulk_deploy() can flag retired-slug restoration and unmanaged slugs in-database.
#
#   scripts/edge-inventory-class-sync.sh [--source <label>]
#
# authorised            -> 'authorised'
# imported_from_deployment -> 'imported' (also authorised; class 'imported' is informational)
# retired               -> 'retired'
# Rows for slugs no longer in any class are deleted. Never touches deployments.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SOURCE="manual"
while [ $# -gt 0 ]; do
  case "$1" in
    --source) SOURCE="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
TMP="$(mktemp -t edge-class.XXXXXX)"
trap 'rm -f "$TMP"' EXIT
python3 - "$ROOT/scripts/edge-function-inventory.json" "$SOURCE" > "$TMP" <<'PY'
import json, sys
inv = json.load(open(sys.argv[1])); source = sys.argv[2].replace("'", "''")
cls = {}
for s in inv.get("authorised", []): cls[s] = "authorised"
for s in inv.get("imported_from_deployment", {}): cls[s] = "imported"
for s in inv.get("retired", {}): cls[s] = "retired"
cls.pop("node_modules", None)
rows = ",\n".join("('%s','%s','%s')" % (s.replace("'", "''"), c, source) for s, c in sorted(cls.items()))
print("BEGIN;")
print("INSERT INTO public.ops_edge_inventory_class (slug, class, source) VALUES\n%s\nON CONFLICT (slug) DO UPDATE SET class = EXCLUDED.class, source = EXCLUDED.source, updated_at = now() WHERE public.ops_edge_inventory_class.class IS DISTINCT FROM EXCLUDED.class;" % rows)
print("DELETE FROM public.ops_edge_inventory_class WHERE slug NOT IN (%s);" % ",".join("'%s'" % s.replace("'", "''") for s in cls))
print("COMMIT;")
print("SELECT class, count(*) FROM public.ops_edge_inventory_class GROUP BY 1 ORDER BY 1;")
PY
supabase db query --linked --workdir "$ROOT" -f "$TMP" 2>/dev/null | python3 -c 'import sys,json
raw=sys.stdin.read(); i=raw.find("{")
try:
  d=json.loads(raw[i:]); print(" ".join("%s=%s"%(r["class"],r["count"]) for r in d.get("rows",[])))
except Exception: print(raw[:300])'
