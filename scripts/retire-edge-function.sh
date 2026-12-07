#!/usr/bin/env bash
# Controlled, traceable retirement of ONE deployed Edge function.
#
#   scripts/retire-edge-function.sh <slug> --reason "<why>" --approval "<directive / ticket>" [--dry-run]
#
# Gates (all must pass):
#   1. clean working tree, HEAD == origin/main
#   2. slug is NOT in scripts/edge-function-inventory.json `authorised` and has NO
#      supabase/functions/<slug> directory at HEAD (so no publisher / tree deploy can restore it)
#   3. slug is listed in `unmanaged_deployed` (investigated) and not already `retired`
#   4. function exists on the provider (Management API)
#   5. exclusive ops_edge_publish_lock lease
# Evidence preserved BEFORE deletion in docs/edge_retirements/<date>_<slug>/:
#   source/ (exact deployed bundle via `supabase functions download`), metadata.json
#   (Management API object), source.sha256, probe_pre.txt (status code + bytes only).
# Then: `supabase functions delete`, verify Management API 404 + endpoint non-2xx, post
# snapshot, ops_edge_publish_log row (outcome retired|retire_failed), inventory JSON moves
# slug to `retired`, docs/edge_publish_log/publish-log.jsonl append, commit + push.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PROJECT_REF="${SUPABASE_PROJECT_REF:-thazislrdkjpvvghtvzo}"
INVENTORY="$ROOT/scripts/edge-function-inventory.json"
LOG_FILE="$ROOT/docs/edge_publish_log/publish-log.jsonl"
LOCK_TTL_MIN=15

SLUG="${1:-}"; shift || true
REASON=""; APPROVAL=""; DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --reason) REASON="$2"; shift 2;;
    --approval) APPROVAL="$2"; shift 2;;
    --dry-run) DRY_RUN=1; shift;;
    *) echo "unknown arg $1" >&2; exit 2;;
  esac
done
[ -n "$SLUG" ] || { echo "usage: $0 <slug> --reason <text> --approval <ref> [--dry-run]" >&2; exit 2; }
[ -n "$REASON" ] || { echo "--reason required" >&2; exit 2; }
[ -n "$APPROVAL" ] || { echo "--approval required (owner directive / ticket)" >&2; exit 2; }
printf '%s' "$SLUG" | grep -Eq '^[a-z0-9][a-z0-9-]*$' || { echo "invalid slug" >&2; exit 2; }

cd "$ROOT"
OPERATOR="$(git config user.email 2>/dev/null || true)@$(hostname -s)"
TOKEN="${SUPABASE_ACCESS_TOKEN:-$(cat "$HOME/.supabase/access-token")}"
API="https://api.supabase.com/v1/projects/$PROJECT_REF/functions/$SLUG"
ENDPOINT="https://$PROJECT_REF.supabase.co/functions/v1/$SLUG"

dbq() { supabase db query --linked --workdir "$ROOT" --output-format json "$1" 2>/dev/null | python3 -c 'import sys,json
raw=sys.stdin.read()
try: d=json.loads(raw)
except Exception: sys.exit("db query transport error: "+raw[:300])
rows=d.get("rows",d) if isinstance(d,dict) else d
print(json.dumps(rows))'; }
sqlq() { printf "%s" "$1" | sed "s/'/''/g"; }
LOCK_HELD=0
release_lock() {
  [ "$LOCK_HELD" = 1 ] || return 0
  dbq "UPDATE public.ops_edge_publish_lock SET holder=NULL, reason=NULL, acquired_at=NULL, expires_at=NULL WHERE singleton AND holder='$(sqlq "$OPERATOR")'" >/dev/null || true
  LOCK_HELD=0
}
fail() { echo "GATE FAIL: $*" >&2; release_lock || true; exit 1; }
acquire_lock() {
  local got
  got="$(dbq "UPDATE public.ops_edge_publish_lock SET holder='$(sqlq "$OPERATOR")', reason='$(sqlq "retire $SLUG: $REASON")', acquired_at=now(), expires_at=now()+interval '$LOCK_TTL_MIN minutes' WHERE singleton AND (holder IS NULL OR holder='$(sqlq "$OPERATOR")' OR expires_at < now()) RETURNING holder")"
  [ "$got" != "[]" ] || fail "publish lock held by another operator: $(dbq "SELECT holder, reason, expires_at FROM public.ops_edge_publish_lock")"
  LOCK_HELD=1
}
snapshot() { "$ROOT/scripts/edge-inventory-snapshot.sh" --source "$1"; }
# Mirror inventory classes before each snapshot so detection sees current authorised/retired sets (best-effort, detect-only).
class_sync() { "$ROOT/scripts/edge-inventory-class-sync.sh" --source "$1" >/dev/null 2>&1 || echo "warn: class sync failed ($1)" >&2; }
probe() { # -> "<http_code> <bytes>" ; body discarded, never printed
  curl -sS -o /dev/null -w '%{http_code} %{size_download}' -X GET "$ENDPOINT" -H "Content-Type: application/json" --max-time 20 || echo "000 0"
}

# ── Gate 1 ───────────────────────────────────────────────────────────────────
[ -z "$(git status --porcelain)" ] || fail "working tree not clean"
git fetch -q origin main
HEAD_SHA="$(git rev-parse HEAD)"
[ "$HEAD_SHA" = "$(git rev-parse origin/main)" ] || fail "HEAD != origin/main"

# ── Gate 2/3: inventory state ────────────────────────────────────────────────
python3 - "$INVENTORY" "$SLUG" <<'PY' || fail "inventory gate failed for $SLUG"
import json, sys
inv = json.load(open(sys.argv[1])); slug = sys.argv[2]
if slug in inv.get("authorised", []): sys.exit("slug is authorised (managed) — remove from main first, do not retire blindly")
if slug in inv.get("retired", {}): sys.exit("slug already retired")
if slug not in inv.get("unmanaged_deployed", {}): sys.exit("slug not in unmanaged_deployed — investigate and record it first")
PY
[ ! -e "$ROOT/supabase/functions/$SLUG" ] || fail "supabase/functions/$SLUG exists at HEAD — a tree deploy could restore it; delete from git first"

# ── Gate 4: provider state ───────────────────────────────────────────────────
META_JSON="$(curl -fsS -H "Authorization: Bearer $TOKEN" "$API")" || fail "function '$SLUG' not found on provider"
read -r PRE_V PRE_EZ PRE_JWT FN_ID <<< "$(printf '%s' "$META_JSON" | python3 -c 'import sys,json; f=json.load(sys.stdin); print(f.get("version"), f.get("ezbr_sha256"), f.get("verify_jwt"), f.get("id"))')"

# ── Evidence (before any mutation) ───────────────────────────────────────────
STAMP="$(date -u +%Y-%m-%d)"
EVID="$ROOT/docs/edge_retirements/${STAMP}_${SLUG}"
mkdir -p "$EVID/source"
printf '%s\n' "$META_JSON" | python3 -m json.tool > "$EVID/metadata.json"
DL="$(mktemp -d -t edge-retire.XXXXXX)"
( cd "$DL" && supabase functions download "$SLUG" --project-ref "$PROJECT_REF" >/dev/null 2>&1 ) || fail "could not download deployed source for $SLUG"
# keep the function dir and only the _shared files it (transitively) imports
python3 - "$DL/supabase/functions" "$SLUG" "$EVID/source" <<'PY'
import os, re, shutil, sys
base, slug, out = sys.argv[1:]
seen = set()
def walk(path):
    if path in seen or not os.path.isfile(path): return
    seen.add(path)
    for m in re.finditer(r'from\s+"(\.{1,2}/[^"]+)"', open(path, encoding="utf-8", errors="replace").read()):
        walk(os.path.normpath(os.path.join(os.path.dirname(path), m.group(1))))
fn_dir = os.path.join(base, slug)
for root, _, files in os.walk(fn_dir):
    for f in files: walk(os.path.join(root, f))
for p in sorted(seen):
    rel = os.path.relpath(p, base); dst = os.path.join(out, rel)
    os.makedirs(os.path.dirname(dst), exist_ok=True); shutil.copy2(p, dst)
dj = os.path.join(base, "deno.json")
if os.path.exists(dj): shutil.copy2(dj, os.path.join(out, "deno.json"))
PY
rm -rf "$DL"
( cd "$EVID/source" && find . -type f | sort | xargs shasum -a 256 ) > "$EVID/source.sha256"
SRC_SHA256="$(shasum -a 256 "$EVID/source.sha256" | cut -d' ' -f1)"
PROBE_PRE="$(probe)"
echo "$PROBE_PRE" > "$EVID/probe_pre.txt"
echo "evidence: $EVID  v$PRE_V ezbr ${PRE_EZ:0:12} verify_jwt=$PRE_JWT probe_pre=$PROBE_PRE"

# ── Lock + snapshot ──────────────────────────────────────────────────────────
acquire_lock; trap 'release_lock' EXIT
class_sync "retire_pre"
PRE_SNAPSHOT="$(snapshot "retire_pre")"

OUTCOME="retired"; DETAIL_EXTRA="{}"; PROBE_POST="n/a"; API_POST="n/a"
if [ "$DRY_RUN" = 1 ]; then
  OUTCOME="dry_run"
else
  if ! supabase functions delete "$SLUG" --project-ref "$PROJECT_REF" >/tmp/edge-retire-"$SLUG".log 2>&1; then
    OUTCOME="retire_failed"
    DETAIL_EXTRA="$(python3 -c 'import json,sys; print(json.dumps({"delete_log": open(sys.argv[1]).read()[-2000:]}))' /tmp/edge-retire-"$SLUG".log)"
  else
    sleep 3
    API_POST="$(curl -sS -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $TOKEN" "$API" || echo 000)"
    PROBE_POST="$(probe)"
    echo "$PROBE_POST" > "$EVID/probe_post.txt"
    case "$API_POST" in 404) ;; *) OUTCOME="retire_failed"; DETAIL_EXTRA="{\"api_post_status\":\"$API_POST\"}";; esac
    case "$PROBE_POST" in 2*) OUTCOME="retire_failed"; DETAIL_EXTRA="{\"endpoint_still_2xx\":\"$PROBE_POST\"}";; esac
  fi
fi
POST_SNAPSHOT="$(snapshot "retire_post")"

ROW="$(python3 - "$SLUG" "$OUTCOME" "$PRE_V" "$PRE_EZ" "$PRE_JWT" "$FN_ID" "$HEAD_SHA" "$OPERATOR" "$REASON" "$APPROVAL" "$EVID" "$SRC_SHA256" "$PROBE_PRE" "$PROBE_POST" "$API_POST" "$PRE_SNAPSHOT" "$POST_SNAPSHOT" "$DETAIL_EXTRA" <<'PY'
import json, sys, datetime, os
(slug, outcome, pre_v, pre_ez, jwt, fn_id, sha, op, reason, approval, evid, src_sha, p_pre, p_post, api_post, snap_pre, snap_post, extra) = sys.argv[1:]
d = json.loads(extra) if extra else {}
d.update({"action": "retire", "approval": approval, "function_id": fn_id, "evidence_dir": os.path.relpath(evid, os.getcwd()),
          "source_manifest_sha256": src_sha, "probe_pre": p_pre, "probe_post": p_post, "api_post_status": api_post,
          "snapshot_pre": snap_pre, "snapshot_post": snap_post})
row = {"published_at": datetime.datetime.now(datetime.timezone.utc).isoformat(), "operator": op, "git_sha": sha, "git_branch": "main",
       "slug": slug, "function_tree_sha": None, "shared_tree_sha": None, "pre_version": int(pre_v) if pre_v.isdigit() else None, "post_version": None,
       "pre_ezbr_sha256": None if pre_ez == "null" else pre_ez, "post_ezbr_sha256": None, "verify_jwt": None if jwt == "null" else (jwt == "True"),
       "financial": False, "financial_approval": None, "ci_run_id": None, "ci_conclusion": None, "reason": reason, "rollback_of_git_sha": None,
       "outcome": outcome, "detail": d}
print(json.dumps(row, separators=(",", ":")))
PY
)"
mkdir -p "$(dirname "$LOG_FILE")"; echo "$ROW" >> "$LOG_FILE"
dbq "INSERT INTO public.ops_edge_publish_log (operator, git_sha, git_branch, slug, function_tree_sha, shared_tree_sha, pre_version, post_version, pre_ezbr_sha256, post_ezbr_sha256, verify_jwt, financial, financial_approval, ci_run_id, ci_conclusion, reason, rollback_of_git_sha, outcome, detail)
  SELECT operator, git_sha, git_branch, slug, function_tree_sha, shared_tree_sha, pre_version, post_version, pre_ezbr_sha256, post_ezbr_sha256, verify_jwt, financial, financial_approval, ci_run_id, ci_conclusion, reason, rollback_of_git_sha, outcome, detail
  FROM jsonb_to_record('$(sqlq "$ROW")'::jsonb) AS r(operator text, git_sha text, git_branch text, slug text, function_tree_sha text, shared_tree_sha text, pre_version int, post_version int, pre_ezbr_sha256 text, post_ezbr_sha256 text, verify_jwt boolean, financial boolean, financial_approval text, ci_run_id text, ci_conclusion text, reason text, rollback_of_git_sha text, outcome text, detail jsonb) RETURNING id" >/dev/null
release_lock

if [ "$OUTCOME" = "retired" ]; then
  python3 - "$INVENTORY" "$SLUG" "$PRE_V" "$PRE_EZ" "$PRE_JWT" "$FN_ID" "$STAMP" "$REASON" "$APPROVAL" "$(realpath --relative-to="$ROOT" "$EVID" 2>/dev/null || python3 -c 'import os,sys;print(os.path.relpath(sys.argv[1],sys.argv[2]))' "$EVID" "$ROOT")" "$SRC_SHA256" <<'PY'
import json, sys
p, slug, v, ez, jwt, fn_id, stamp, reason, approval, evid, src = sys.argv[1:]
inv = json.load(open(p))
prior = inv["unmanaged_deployed"].pop(slug, {})
inv.setdefault("retired", {})[slug] = {"retired_at": stamp, "deployed_version_at_retirement": int(v) if v.isdigit() else None,
    "ezbr_sha256": None if ez == "null" else ez, "verify_jwt": None if jwt == "null" else jwt == "True", "function_id": fn_id,
    "reason": reason, "approval": approval, "evidence_dir": evid, "source_manifest_sha256": src, "prior_investigation": prior}
json.dump(inv, open(p, "w"), indent=1, ensure_ascii=False); open(p, "a").write("\n")
PY
fi

echo "$SLUG: $OUTCOME (pre v$PRE_V, api_post=$API_POST, probe_post=$PROBE_POST) snapshots $PRE_SNAPSHOT → $POST_SNAPSHOT"
git add "$LOG_FILE" "$EVID" "$INVENTORY"
[ "$OUTCOME" = "retired" ] && class_sync "retire_post"
git commit -q -m "edge retirement: $SLUG ($OUTCOME) — $REASON [$APPROVAL]"
git push -q origin HEAD:main
echo "committed $(git rev-parse --short HEAD)"
[ "$OUTCOME" = "retired" ] || [ "$OUTCOME" = "dry_run" ]
