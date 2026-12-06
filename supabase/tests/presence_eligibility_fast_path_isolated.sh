#!/usr/bin/env bash
# =============================================================================
# Presence location eligibility fast path — behavioural + concurrency harness (LOCAL DB only).
#
#   bash supabase/tests/presence_eligibility_fast_path_isolated.sh
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres  (default)
#
# Requires 20270310170000_presence_location_eligibility_fast_path.sql applied locally.
#
#   B   behavioural: presence_eligibility_fast_path_isolated.sql (call counting via
#       track_functions=pl: ONE full document evaluation on the first sample of the
#       London day, ZERO afterwards, self-heal on the next day, write-time guards,
#       vehicle trigger, legacy writers still trigger-synced)
#   C1  concurrency: Go Offline (intent=false) commits WHILE a location sample is in
#       flight → the sample must NOT restore is_online=true
#   C2  concurrency: Admin document rejection commits WHILE a sample is in flight →
#       is_online=false, documents_approved=false after both
#
# - Refuses any non-local DB_URL.  - Pure SQL (no Edge / push).
# - Restores every touched row; exit != 0 on any FAIL or worker error.
# =============================================================================
set -uo pipefail
export PATH=/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
HERE="$(cd "$(dirname "$0")" && pwd)"
DB_URL="${DB_URL:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT

case "$DB_URL" in
  *@127.0.0.1:*|*@localhost:*|*@127.0.0.1/*|*@localhost/*) ;;
  *) echo "REFUSING: DB_URL must be a LOCAL database (127.0.0.1/localhost). Got: $DB_URL" >&2; exit 2 ;;
esac

PSQL=(psql "$DB_URL" -X -q -At -v ON_ERROR_STOP=1)
FAILS=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILS=$((FAILS+1)); }

echo "=== presence eligibility fast path harness ==="

DRIVER="$("${PSQL[@]}" -c "select d.id from public.drivers d where d.deleted_at is null and public.assert_driver_presence_online_eligible(d.id)->>'code'='OK' order by d.created_at limit 1")"
if [ -z "$DRIVER" ]; then echo "BLOCKER: no fully eligible local driver (assert OK)" >&2; exit 3; fi
echo "driver under test: $DRIVER"

echo
echo "=== B: behavioural (call counting) ==="
if ! psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v driver_id="$DRIVER" -f "$HERE/presence_eligibility_fast_path_isolated.sql" > "$WORK/b.out" 2>&1; then
  cat "$WORK/b.out"; fail "behavioural script errored"; 
else
  grep -E '^ *(PASS|FAIL)' "$WORK/b.out" || true
  bfails="$("${PSQL[@]}" -c "select count(*) from pef_iso.verdict where verdict='FAIL'")"
  if [ "$bfails" = "0" ]; then pass "behavioural: 0 FAIL"; else fail "behavioural: $bfails FAIL"; fi
fi

# ---------------------------------------------------------------------------
# Concurrency helpers: session A holds the drivers row, session B publishes a
# sample (blocks on the FOR NO KEY UPDATE), A commits its eligibility change,
# B completes → final state must be offline.
# ---------------------------------------------------------------------------
SR="select set_config('request.jwt.claims','{\"role\":\"service_role\"}',false), set_config('request.jwt.claim.role','service_role',false);"

prep_online() {
  "${PSQL[@]}" -c "$SR
    begin;
    select public.allow_driver_availability_write();
    update public.drivers set driver_online_intent=true, is_online=true, online_since=now() where id='$DRIVER';
    commit;
    insert into public.driver_presence(driver_id,status,presence_health,updated_at) values ('$DRIVER','online','healthy',now())
      on conflict (driver_id) do update set status='online', presence_health='healthy', offline_reason=null,
      eligibility_revalidated_on=public.driver_compliance_today_london(), last_gps_recorded_at=null, location_sequence=null;" >/dev/null
}

run_race() {
  local name="$1" a_sql="$2" rc_b=0
  prep_online
  # Session A: lock + change + hold 700 ms + commit
  psql "$DB_URL" -X -q -v ON_ERROR_STOP=1 > "$WORK/a.out" 2>&1 <<SQL &
$SR
begin;
select 1 from public.drivers where id='$DRIVER' for update;
$a_sql
select pg_sleep(0.7);
commit;
SQL
  local pid_a=$!
  sleep 0.25
  # Session B: location sample (must wait for A)
  "${PSQL[@]}" -c "$SR
    select public.submit_driver_location_sample(p_driver_id=>'$DRIVER', p_lat=>52.05, p_lng=>-0.76, p_gps_recorded_at=>now(),
      p_accuracy=>5, p_heading=>10, p_speed=>4, p_app_state=>'foreground', p_platform=>'android', p_source=>'foreground_gps', p_location_sequence=>5000)->>'presence_updated';" 2>&1 | tail -1 > "$WORK/b_$name.out"; rc_b=${PIPESTATUS[0]}
  wait "$pid_a"; local rc_a=$?
  if [ $rc_a -ne 0 ]; then cat "$WORK/a.out"; fail "$name: session A errored"; fi
  if [ $rc_b -ne 0 ]; then cat "$WORK/b_$name.out"; fail "$name: session B errored"; fi
  local final
  final="$("${PSQL[@]}" -c "select coalesce(is_online,false)::text||'/'||coalesce(driver_online_intent,false)::text||'/'||coalesce(documents_approved,false)::text from public.drivers where id='$DRIVER'")"
  echo "$name final is_online/intent/documents_approved = $final (sample presence_updated=$(cat "$WORK/b_$name.out"))"
  echo "$final"
}

echo
echo "=== C1: Go Offline commits while a sample is in flight ==="
out="$(run_race C1 "select public.allow_driver_availability_write(); update public.drivers set driver_online_intent=false, is_online=false, online_since=null where id='$DRIVER';
update public.driver_presence set status='offline', presence_health='offline', offline_reason='manual_go_offline', last_offline_at=now() where driver_id='$DRIVER';")"
echo "$out" | sed '$d'
case "$(echo "$out" | tail -1)" in
  false/false/*) pass "C1 sample could not restore is_online after Go Offline" ;;
  *) fail "C1 sample restored online state: $(echo "$out" | tail -1)" ;;
esac

echo
echo "=== C2: Admin document rejection commits while a sample is in flight ==="
DOC="$("${PSQL[@]}" -c "select id from public.documents where driver_id='$DRIVER' and document_type='driving_licence' and coalesce(is_current,true) and status='approved' order by updated_at desc limit 1")"
if [ -z "$DOC" ]; then fail "C2: no current approved driving_licence for driver"; else
  out="$(run_race C2 "alter table public.documents disable trigger trg_enforce_document_lock; alter table public.documents disable trigger trg_guard_driver_document_writes;
update public.documents set status='rejected' where id='$DOC';
alter table public.documents enable trigger trg_enforce_document_lock; alter table public.documents enable trigger trg_guard_driver_document_writes;")"
  echo "$out" | sed '$d'
  case "$(echo "$out" | tail -1)" in
    false/false/false) pass "C2 sample could not restore is_online after document rejection" ;;
    *) fail "C2 unexpected state: $(echo "$out" | tail -1)" ;;
  esac
  # restore document
  "${PSQL[@]}" -c "$SR alter table public.documents disable trigger trg_enforce_document_lock; alter table public.documents disable trigger trg_guard_driver_document_writes;
    update public.documents set status='approved' where id='$DOC';
    alter table public.documents enable trigger trg_enforce_document_lock; alter table public.documents enable trigger trg_guard_driver_document_writes;" >/dev/null
  restored="$("${PSQL[@]}" -c "select documents_approved from public.drivers where id='$DRIVER'")"
  [ "$restored" = "t" ] && pass "C2 document restored → documents_approved=true" || fail "C2 restore left documents_approved=$restored"
fi

# restore offline baseline for the driver
"${PSQL[@]}" -c "$SR begin; select public.allow_driver_availability_write(); update public.drivers set driver_online_intent=false, is_online=false, online_since=null where id='$DRIVER'; commit;
  update public.driver_presence set status='offline', presence_health='offline', eligibility_revalidated_on=null where driver_id='$DRIVER';" >/dev/null
"${PSQL[@]}" -c "drop schema if exists pef_iso cascade" >/dev/null

echo
if [ "$FAILS" -eq 0 ]; then echo "RESULT: PASS"; exit 0; else echo "RESULT: FAIL ($FAILS)"; exit 1; fi
