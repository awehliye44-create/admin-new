#!/usr/bin/env bash
# ONECAB — the ONE authoritative production Edge publisher.
#
#   scripts/publish-edge-functions.sh --slugs a,b,c --reason "<why>" [options]
#
# Options
#   --slugs <csv>                 explicit function slugs (required; never "all")
#   --reason <text>               recorded in ops_edge_publish_log (required)
#   --approve-financial <ticket>  required when any slug is financial-classified
#   --ci-override <reason>        publish although CI for HEAD is not "success" (recorded)
#   --rollback-to <git-sha>       deploy the function directories from that commit instead of HEAD
#   --dry-run                     run every gate, log outcome=dry_run, deploy nothing
#   --no-commit                   do not commit/push the JSONL publish log
#
# Gates (all mandatory, in order)
#   1. clean working tree, HEAD == origin/main after fetch (unless --rollback-to)
#   2b. security floor: slugs in inventory security_floor may only be published from a tree whose markers hold
#   2. every slug exists in scripts/edge-function-inventory.json "authorised"
#   3. GitHub Actions for HEAD concluded "success" (or --ci-override, recorded)
#   4. financial slugs (#92E FIN_RE) need --approve-financial
#   5. exclusive lease on public.ops_edge_publish_lock (15 min, renewed per slug)
# Per slug: inventory pre-snapshot → supabase functions deploy → post-snapshot → verify the
# version advanced and ezbr_sha256 changed or content identical → append
# ops_edge_publish_log + docs/edge_publish_log/publish-log.jsonl.
set -euo pipefail

PROJECT_REF="${SUPABASE_PROJECT_REF:-thazislrdkjpvvghtvzo}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
INVENTORY="$ROOT/scripts/edge-function-inventory.json"
LOG_FILE="$ROOT/docs/edge_publish_log/publish-log.jsonl"
FIN_RE='(payment|capture|revolut|preauth|fare|increment|refund|hold|settle|wallet|payout|invoice|receivable|auth|ledger|commission|tip|orphan|recovery|finance)'
LOCK_TTL_MIN=15

SLUGS=""; REASON=""; FIN_APPROVAL=""; CI_OVERRIDE=""; ROLLBACK_TO=""; DRY_RUN=0; NO_COMMIT=0
while [ $# -gt 0 ]; do
  case "$1" in
    --slugs) SLUGS="$2"; shift 2 ;;
    --reason) REASON="$2"; shift 2 ;;
    --approve-financial) FIN_APPROVAL="$2"; shift 2 ;;
    --ci-override) CI_OVERRIDE="$2"; shift 2 ;;
    --rollback-to) ROLLBACK_TO="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --no-commit) NO_COMMIT=1; shift ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done
[ -n "$SLUGS" ] || { echo "ERROR: --slugs is required (explicit list, never all)" >&2; exit 2; }
[ -n "$REASON" ] || { echo "ERROR: --reason is required" >&2; exit 2; }
IFS=',' read -r -a SLUG_LIST <<< "$SLUGS"

cd "$ROOT"
OPERATOR="$(git config user.email 2>/dev/null || true)@$(hostname -s)"
TOKEN="${SUPABASE_ACCESS_TOKEN:-$(cat "$HOME/.supabase/access-token")}"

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

# ── Gate 1: tree + ref ────────────────────────────────────────────────────────
[ -z "$(git status --porcelain)" ] || fail "working tree not clean"
git fetch -q origin main
HEAD_SHA="$(git rev-parse HEAD)"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
if [ -z "$ROLLBACK_TO" ]; then
  [ "$HEAD_SHA" = "$(git rev-parse origin/main)" ] || fail "HEAD ($HEAD_SHA) != origin/main"
  SRC_SHA="$HEAD_SHA"; WORKDIR="$ROOT"
else
  SRC_SHA="$(git rev-parse --verify "$ROLLBACK_TO^{commit}")" || fail "unknown rollback sha"
  git merge-base --is-ancestor "$SRC_SHA" origin/main || fail "rollback target is not on origin/main"
  WORKDIR="$(mktemp -d -t edge-rollback.XXXXXX)"
  git worktree add -q --detach "$WORKDIR" "$SRC_SHA"
  trap 'git worktree remove --force "$WORKDIR" 2>/dev/null || true' EXIT
fi

# ── Gate 2: authorised inventory ─────────────────────────────────────────────
for s in "${SLUG_LIST[@]}"; do
  python3 -c 'import json,sys; inv=json.load(open(sys.argv[1])); sys.exit(2 if sys.argv[2] in inv.get("retired",{}) else (0 if sys.argv[2] in inv["authorised"] else 1))' "$INVENTORY" "$s" \
    || { rc=$?; [ "$rc" = 2 ] && fail "slug '$s' is RETIRED (scripts/edge-function-inventory.json) — retired functions are never republished"; fail "slug '$s' is not in scripts/edge-function-inventory.json authorised list"; }
  [ -d "$WORKDIR/supabase/functions/$s" ] || fail "supabase/functions/$s missing at $SRC_SHA"
done

# ── Gate 2b: security floor (no rollback to retired insecure code) ───────────
for s in "${SLUG_LIST[@]}"; do
  python3 - "$INVENTORY" "$s" "$WORKDIR" <<'PY' || fail "slug '$s' fails the security floor at $SRC_SHA (scripts/edge-function-inventory.json security_floor) — this source tree still contains retired insecure code and must never be published"
import json, sys, os
inv = json.load(open(sys.argv[1])); slug = sys.argv[2]; root = sys.argv[3]
floor = inv.get("security_floor", {})
if slug not in floor.get("slugs", []): sys.exit(0)
for m in floor.get("markers", []):
    path = os.path.join(root, m["file"])
    if not os.path.exists(path): sys.exit(1)
    src = open(path, encoding="utf-8").read()
    if any(x not in src for x in m.get("must_contain", [])): sys.exit(1)
    if any(x in src for x in m.get("must_not_contain", [])): sys.exit(1)
sys.exit(0)
PY
done

# ── Gate 3: CI ────────────────────────────────────────────────────────────────
CI_JSON="$(gh run list --repo "$(git remote get-url origin | sed -E 's#(git@github.com:|https://github.com/)##; s#\.git$##')" --commit "$SRC_SHA" --json databaseId,conclusion,status,name --limit 10 2>/dev/null || echo '[]')"
read -r CI_RUN_ID CI_CONCLUSION <<< "$(printf '%s' "$CI_JSON" | python3 -c 'import sys,json
runs=json.load(sys.stdin)
ci=[x for x in runs if str(x.get("name","")).lower().startswith("ci")] or runs
if not ci: print("- none")
else: print(ci[0].get("databaseId"), ci[0].get("conclusion") or ci[0].get("status") or "unknown")')"
[ "$CI_RUN_ID" = "-" ] && CI_RUN_ID=""
if [ "$CI_CONCLUSION" != "success" ]; then
  [ -n "$CI_OVERRIDE" ] || fail "CI for $SRC_SHA is '$CI_CONCLUSION' (pass --ci-override \"<reason>\" to record an override)"
fi

# ── Gate 4: financial freeze ─────────────────────────────────────────────────
FIN_SLUGS=()
for s in "${SLUG_LIST[@]}"; do
  if printf '%s' "$s" | grep -Eiq "$FIN_RE"; then FIN_SLUGS+=("$s"); fi
done
if [ "${#FIN_SLUGS[@]}" -gt 0 ] && [ -z "$FIN_APPROVAL" ]; then
  fail "financial-classified slugs (${FIN_SLUGS[*]}) require --approve-financial \"<ticket>\""
fi

# ── Gate 5: exclusive lock ───────────────────────────────────────────────────
acquire_lock() {
  local got
  got="$(dbq "UPDATE public.ops_edge_publish_lock SET holder='$(sqlq "$OPERATOR")', reason='$(sqlq "$REASON")', acquired_at=now(), expires_at=now()+interval '$LOCK_TTL_MIN minutes' WHERE singleton AND (holder IS NULL OR holder='$(sqlq "$OPERATOR")' OR expires_at < now()) RETURNING holder")"
  [ "$got" != "[]" ] || fail "publish lock held by another operator: $(dbq "SELECT holder, reason, expires_at FROM public.ops_edge_publish_lock")"
  LOCK_HELD=1
}
acquire_lock
trap 'release_lock' EXIT

snapshot() { "$ROOT/scripts/edge-inventory-snapshot.sh" --source "$1"; }
# Mirror inventory classes before each snapshot so detection sees current authorised/retired sets (best-effort, detect-only).
class_sync() { "$ROOT/scripts/edge-inventory-class-sync.sh" --source "$1" >/dev/null 2>&1 || echo "warn: class sync failed ($1)" >&2; }
fn_meta() { # slug -> version|ezbr|verify_jwt
  curl -fsS -H "Authorization: Bearer $TOKEN" "https://api.supabase.com/v1/projects/$PROJECT_REF/functions/$1" \
    | python3 -c 'import sys,json; f=json.load(sys.stdin); print(f.get("version"), f.get("ezbr_sha256"), f.get("verify_jwt"))' 2>/dev/null || echo "null null null"
}

mkdir -p "$(dirname "$LOG_FILE")"
SHARED_TREE="$(git rev-parse "$SRC_SHA:supabase/functions/_shared")"
class_sync "publisher_pre"
PRE_SNAPSHOT="$(snapshot "publisher_pre")"
echo "pre-snapshot $PRE_SNAPSHOT  src=$SRC_SHA  ci=$CI_CONCLUSION  dry_run=$DRY_RUN"

OVERALL=0
for s in "${SLUG_LIST[@]}"; do
  acquire_lock
  FN_TREE="$(git rev-parse "$SRC_SHA:supabase/functions/$s")"
  read -r PRE_V PRE_EZ PRE_JWT <<< "$(fn_meta "$s")"
  IS_FIN=false; printf '%s' "$s" | grep -Eiq "$FIN_RE" && IS_FIN=true
  OUTCOME="deployed"; DETAIL="{}"
  if [ "$DRY_RUN" = 1 ]; then
    OUTCOME="dry_run"; POST_V="$PRE_V"; POST_EZ="$PRE_EZ"; POST_JWT="$PRE_JWT"
  else
    if ! (cd "$WORKDIR" && supabase functions deploy "$s" --project-ref "$PROJECT_REF" >/tmp/edge-deploy-"$s".log 2>&1); then
      OUTCOME="failed"; DETAIL="$(python3 -c 'import json,sys; print(json.dumps({"deploy_log": open(sys.argv[1]).read()[-2000:]}))' /tmp/edge-deploy-"$s".log)"
      POST_V="$PRE_V"; POST_EZ="$PRE_EZ"; POST_JWT="$PRE_JWT"; OVERALL=1
    else
      read -r POST_V POST_EZ POST_JWT <<< "$(fn_meta "$s")"
      if [ "$POST_V" = "null" ] || [ "$POST_V" -le "${PRE_V:-0}" ] 2>/dev/null; then OUTCOME="verify_failed"; OVERALL=1; fi
      if [ "$PRE_JWT" != "$POST_JWT" ]; then OUTCOME="verify_failed"; OVERALL=1; DETAIL='{"verify_jwt_changed":true}'; fi
    fi
  fi
  ROW="$(python3 - "$s" "$OUTCOME" "$PRE_V" "$POST_V" "$PRE_EZ" "$POST_EZ" "$POST_JWT" "$IS_FIN" "$FN_TREE" "$SHARED_TREE" "$SRC_SHA" "$BRANCH" "$OPERATOR" "$REASON" "$FIN_APPROVAL" "$CI_RUN_ID" "$CI_CONCLUSION" "$ROLLBACK_TO" "$CI_OVERRIDE" "$DETAIL" <<'PY'
import json, sys, datetime
(slug, outcome, pre_v, post_v, pre_ez, post_ez, jwt, fin, fn_tree, shared_tree, sha, branch, op, reason, fin_appr, ci_id, ci_c, rb, ci_ov, detail) = sys.argv[1:]
def iv(x):
    try: return int(x)
    except Exception: return None
d = json.loads(detail) if detail else {}
if ci_ov: d["ci_override"] = ci_ov
row = {"published_at": datetime.datetime.now(datetime.timezone.utc).isoformat(), "operator": op, "git_sha": sha, "git_branch": branch,
       "slug": slug, "function_tree_sha": fn_tree, "shared_tree_sha": shared_tree, "pre_version": iv(pre_v), "post_version": iv(post_v),
       "pre_ezbr_sha256": None if pre_ez == "null" else pre_ez, "post_ezbr_sha256": None if post_ez == "null" else post_ez,
       "verify_jwt": None if jwt == "null" else (jwt == "True"), "financial": fin == "true", "financial_approval": fin_appr or None,
       "ci_run_id": ci_id or None, "ci_conclusion": ci_c, "reason": reason, "rollback_of_git_sha": rb or None, "outcome": outcome, "detail": d}
print(json.dumps(row, separators=(",", ":")))
PY
)"
  echo "$ROW" >> "$LOG_FILE"
  dbq "INSERT INTO public.ops_edge_publish_log (operator, git_sha, git_branch, slug, function_tree_sha, shared_tree_sha, pre_version, post_version, pre_ezbr_sha256, post_ezbr_sha256, verify_jwt, financial, financial_approval, ci_run_id, ci_conclusion, reason, rollback_of_git_sha, outcome, detail)
    SELECT operator, git_sha, git_branch, slug, function_tree_sha, shared_tree_sha, pre_version, post_version, pre_ezbr_sha256, post_ezbr_sha256, verify_jwt, financial, financial_approval, ci_run_id, ci_conclusion, reason, rollback_of_git_sha, outcome, detail
    FROM jsonb_to_record('$(sqlq "$ROW")'::jsonb) AS r(operator text, git_sha text, git_branch text, slug text, function_tree_sha text, shared_tree_sha text, pre_version int, post_version int, pre_ezbr_sha256 text, post_ezbr_sha256 text, verify_jwt boolean, financial boolean, financial_approval text, ci_run_id text, ci_conclusion text, reason text, rollback_of_git_sha text, outcome text, detail jsonb) RETURNING id" >/dev/null
  echo "$s: $OUTCOME v${PRE_V}→v${POST_V} ezbr ${POST_EZ:0:12} financial=$IS_FIN"
done

POST_SNAPSHOT="$(snapshot "publisher_post")"
echo "post-snapshot $POST_SNAPSHOT"
release_lock

if [ "$NO_COMMIT" = 0 ] && [ -n "$(git status --porcelain -- "$LOG_FILE")" ]; then
  git add "$LOG_FILE"
  git commit -q -m "publish-log: ${SLUGS} @ ${SRC_SHA:0:9} (${OUTCOME})"
  git push -q origin HEAD:main
  echo "publish log committed $(git rev-parse --short HEAD)"
fi
exit "$OVERALL"
