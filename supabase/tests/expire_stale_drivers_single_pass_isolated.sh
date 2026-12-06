#!/usr/bin/env bash
# =============================================================================
# expire_stale_drivers single-pass sweep — behavioural + concurrency harness (LOCAL DB only).
#
#   bash supabase/tests/expire_stale_drivers_single_pass_isolated.sh
#   DB_URL=postgresql://postgres:postgres@127.0.0.1:54322/postgres  (default)
#
# Requires 20270310170000 + 20270310171000 applied locally.
#
#   T1  permanent-empty-run root cause: explicit-offline driver with socket_connected=true
#       → has_work must be FALSE (old predicate: TRUE forever)
#   T2  'offline' action (intent=false, presence still online) → fixed, has_work false after
#   T3  'stale' action (intent, heartbeat > TTL) → degraded + is_online=false, intent kept
#   T4  'repair' action (intent, fresh heartbeat, degraded) → healthy + is_online=true,
#       exactly one full document check when not revalidated today, zero when stamped
#   T5  'repair' on an ineligible driver → is_online=false + degraded, intent kept,
#       has_work false afterwards (no per-tick re-poll)
#   T6  SKIP LOCKED: a row held by another transaction is deferred, the sweep does not
#       wait (< 400 ms while the holder sleeps 1.2 s), next sweep fixes it
#   T7  singleton: advisory lock held elsewhere → sweep returns 0 immediately
# =============================================================================
set -uo pipefail
export PATH=/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:$PATH
export PGOPTIONS="${PGOPTIONS:-} -c client_min_messages=warning"
DB_URL="${DB_URL:-postgresql://postgres:postgres@127.0.0.1:54322/postgres}"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
case "$DB_URL" in
  *@127.0.0.1:*|*@localhost:*|*@127.0.0.1/*|*@localhost/*) ;;
  *) echo "REFUSING: DB_URL must be a LOCAL database (127.0.0.1/localhost). Got: $DB_URL" >&2; exit 2 ;;
esac
# track_functions=pl (SUSET) per session: function-call statistics for the document-check assertions
PSQL=(psql "$DB_URL" -X -q -At -v ON_ERROR_STOP=1 -c "set track_functions='pl'")
FAILS=0
pass() { echo "PASS  $1"; }
fail() { echo "FAIL  $1"; FAILS=$((FAILS+1)); }
SR="select set_config('request.jwt.claims','{\"role\":\"service_role\"}',false), set_config('request.jwt.claim.role','service_role',false);"
q() { "${PSQL[@]}" -o /dev/null -c "$SR" -c "$1"; }
qv() { "${PSQL[@]}" -c "$SR $1" | tail -1; }

echo "=== expire_stale_drivers single-pass harness ==="
for fn in 'public.presence_sweep_action(public.drivers,public.driver_presence,integer)' 'public.evaluate_presence_online_eligibility(public.drivers,date,date)'; do
  if [ "$("${PSQL[@]}" -c "select to_regprocedure('$fn') is not null")" != "t" ]; then echo "BLOCKER: $fn missing" >&2; exit 3; fi
done
DRIVER="$("${PSQL[@]}" -c "select d.id from public.drivers d where d.deleted_at is null and public.assert_driver_presence_online_eligible(d.id)->>'code'='OK' order by d.created_at limit 1")"
[ -n "$DRIVER" ] || { echo "BLOCKER: no fully eligible local driver" >&2; exit 3; }
echo "driver under test: $DRIVER"
ORIG="$(qv "select coalesce(driver_online_intent,false)::text||'|'||coalesce(is_online,false)::text||'|'||coalesce(vehicle_edit_request_status,'') from public.drivers where id='$DRIVER'")"

set_driver() { # intent is_online
  q "begin; select public.allow_driver_availability_write(); update public.drivers set driver_online_intent=$1, is_online=$2, online_since=case when $1 then now() end where id='$DRIVER'; commit;"
}
set_presence() { # status health reason hb_age_s socket revalidated_on_sql
  q "insert into public.driver_presence(driver_id,status,presence_health,updated_at) values ('$DRIVER','offline','offline',now()) on conflict (driver_id) do nothing;
     update public.driver_presence set status='$1', presence_health='$2', offline_reason=$3, last_heartbeat_at=now()-make_interval(secs=>$4), socket_connected=$5, eligibility_revalidated_on=$6, last_offline_at=null where driver_id='$DRIVER';"
}
state() { qv "select coalesce(d.is_online,false)::text||'/'||coalesce(d.driver_online_intent,false)::text||'/'||dp.status||'/'||dp.presence_health||'/'||coalesce(dp.offline_reason,'-')||'/'||coalesce(dp.eligibility_revalidated_on::text,'-') from public.drivers d join public.driver_presence dp on dp.driver_id=d.id where d.id='$DRIVER'"; }
has_work() { qv "select public.expire_stale_drivers_has_work(60)"; }
sweep() { qv "select public.expire_stale_drivers(60)"; }
calls() { qv "select pg_stat_clear_snapshot(); select coalesce((select calls from pg_stat_user_functions where funcname='$1'),0)"; }

# Make sure no OTHER local driver has work, so has_work reflects our driver only.
sweep >/dev/null; sweep >/dev/null
if [ "$(has_work)" != "f" ]; then echo "BLOCKER: local DB has unrelated sweep work: $(qv "select string_agg(d.driver_code||':'||public.presence_sweep_action(d,dp,60),',') from public.drivers d join public.driver_presence dp on dp.driver_id=d.id where public.presence_sweep_action(d,dp,60) is not null")" >&2; exit 3; fi

echo; echo "--- T1 explicit offline + socket_connected=true → no work"
set_driver false false; set_presence offline offline "'manual_go_offline'" 100000 true NULL
[ "$(has_work)" = "f" ] && pass "T1 has_work=false for long-offline driver with socket_connected=true" || fail "T1 has_work=$(has_work) (permanent empty-run bug)"

echo; echo "--- T2 offline action"
set_driver false false; set_presence online healthy NULL 10 true NULL
[ "$(has_work)" = "t" ] || fail "T2 has_work should be true"
sweep >/dev/null; s="$(state)"
[ "$s" = "false/false/offline/offline/manual_go_offline/-" ] && pass "T2 intent=false presence repaired to offline ($s)" || fail "T2 state=$s"
[ "$(has_work)" = "f" ] && pass "T2 has_work=false after sweep" || fail "T2 has_work still true"

echo; echo "--- T3 stale action"
set_driver true true; set_presence online healthy NULL 100 false NULL
sweep >/dev/null; s="$(state)"
[ "$s" = "false/true/online/degraded/-/-" ] && pass "T3 stale heartbeat → degraded + is_online=false, intent kept ($s)" || fail "T3 state=$s"
[ "$(has_work)" = "f" ] && pass "T3 has_work=false after sweep" || fail "T3 has_work still true"

echo; echo "--- T4 repair action (eligible)"
set_driver true false; set_presence online degraded NULL 5 false NULL
c0="$(calls get_driver_document_eligibility_internal)"
sweep >/dev/null; "${PSQL[@]}" -o /dev/null -c "select pg_stat_force_next_flush(); select 1"; sleep 0.2
c1="$(calls get_driver_document_eligibility_internal)"; s="$(state)"; today="$(qv "select public.driver_compliance_today_london()")"
[ "$s" = "true/true/online/healthy/-/$today" ] && pass "T4 repaired to healthy/online + stamped ($s)" || fail "T4 state=$s"
[ $((c1-c0)) -ge 1 ] && pass "T4 full document check ran once when not revalidated today (delta=$((c1-c0)))" || fail "T4 doc calls delta=$((c1-c0))"
set_driver true false; q "update public.driver_presence set presence_health='degraded' where driver_id='$DRIVER'"
c0="$(calls get_driver_document_eligibility_internal)"
sweep >/dev/null; "${PSQL[@]}" -o /dev/null -c "select pg_stat_force_next_flush(); select 1"; sleep 0.2
c1="$(calls get_driver_document_eligibility_internal)"; s="$(state)"
[ "$s" = "true/true/online/healthy/-/$today" ] && [ $((c1-c0)) -eq 0 ] && pass "T4 same-day repair: zero document checks (delta=$((c1-c0)))" || fail "T4b state=$s delta=$((c1-c0))"

echo; echo "--- T5 repair action (ineligible: vehicle change pending)"
q "update public.drivers set vehicle_edit_request_status='pending' where id='$DRIVER'"
set_driver true true; set_presence online healthy NULL 5 false "public.driver_compliance_today_london()"
sweep >/dev/null; s="$(state)"
[ "$s" = "false/true/online/degraded/-/$today" ] && pass "T5 ineligible → is_online=false + degraded, intent kept ($s)" || fail "T5 state=$s"
[ "$(has_work)" = "f" ] && pass "T5 has_work=false afterwards (no per-tick re-poll)" || fail "T5 has_work still true"
q "update public.drivers set vehicle_edit_request_status=NULL where id='$DRIVER'"

echo; echo "--- T6 SKIP LOCKED deferral"
set_driver false false; set_presence online healthy NULL 10 true NULL
psql "$DB_URL" -X -q -o /dev/null -v ON_ERROR_STOP=1 <<SQL &
$SR
begin; select 1 from public.drivers where id='$DRIVER' for no key update; select pg_sleep(1.2); commit;
SQL
pid=$!; sleep 0.2
t0=$(python3 -c 'import time;print(int(time.time()*1000))'); sweep >/dev/null; t1=$(python3 -c 'import time;print(int(time.time()*1000))')
s="$(state)"; wait $pid
[ $((t1-t0)) -lt 400 ] && pass "T6 sweep did not wait on the held row ($((t1-t0)) ms)" || fail "T6 sweep blocked $((t1-t0)) ms"
[ "$s" = "false/false/online/healthy/-/-" ] && pass "T6 held row left untouched (deferred)" || fail "T6 state=$s"
sweep >/dev/null; s="$(state)"
[ "$s" = "false/false/offline/offline/manual_go_offline/-" ] && pass "T6 next sweep processed the deferred row ($s)" || fail "T6 next state=$s"

echo; echo "--- T7 singleton"
set_driver false false; set_presence online healthy NULL 10 true NULL
psql "$DB_URL" -X -q -o /dev/null -v ON_ERROR_STOP=1 <<SQL &
begin; select pg_advisory_xact_lock(hashtext('public.expire_stale_drivers')); select pg_sleep(1.0); commit;
SQL
pid=$!; sleep 0.2
r="$(sweep)"; s="$(state)"; wait $pid
[ "$r" = "0" ] && [ "$s" = "false/false/online/healthy/-/-" ] && pass "T7 concurrent sweep returned 0 without touching rows" || fail "T7 r=$r state=$s"
sweep >/dev/null

# restore
IFS='|' read -r o_int o_onl o_ver <<< "$ORIG"
q "begin; select public.allow_driver_availability_write(); update public.drivers set driver_online_intent=$o_int, is_online=$o_onl, online_since=null, vehicle_edit_request_status=nullif('$o_ver','') where id='$DRIVER'; commit;
   update public.driver_presence set status='offline', presence_health='offline', eligibility_revalidated_on=null, socket_connected=false where driver_id='$DRIVER';"

echo; if [ "$FAILS" -eq 0 ]; then echo "RESULT: PASS"; exit 0; else echo "RESULT: FAIL ($FAILS)"; exit 1; fi
