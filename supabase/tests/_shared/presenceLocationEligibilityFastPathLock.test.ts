/**
 * Lock: P0 2026-12-06 presence pipeline resource correction (§4 / §5 / §6).
 *
 * - upsert_driver_presence evaluates eligibility ONCE per sample on the
 *   row-locked drivers row (drivers → presence lock order), trusts the
 *   trigger-maintained documents_approved flag only for the current London day,
 *   owns the is_online decision (trigger dedupe GUC) and writes is_online as
 *   decision AND row-state-at-write.
 * - expire_stale_drivers: one shared predicate with has_work, advisory-lock
 *   singleton, drivers-first SKIP LOCKED, eligibility only for repair rows.
 * - record_driver_location_publish_diag: problem rows always kept, healthy
 *   Driver rows sampled 1-in-20 unless client-sampled; customer rows untouched.
 *
 * Behavioural proofs live in:
 *   supabase/tests/presence_eligibility_fast_path_isolated.sh
 *   supabase/tests/expire_stale_drivers_single_pass_isolated.sh
 */
import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const FAST_PATH = new URL(
  "../../migrations/20270310170000_presence_location_eligibility_fast_path.sql",
  import.meta.url,
);
const SWEEP = new URL(
  "../../migrations/20270310171000_expire_stale_drivers_single_pass.sql",
  import.meta.url,
);
const DIAG = new URL(
  "../../migrations/20270310172000_location_publish_diag_server_sampling.sql",
  import.meta.url,
);

function fnBody(src: string, name: string): string {
  const start = src.indexOf(`CREATE OR REPLACE FUNCTION public.${name}(`);
  assert(start >= 0, `${name} missing`);
  const end = src.indexOf("$function$;", start);
  assert(end > start, `${name} body end missing`);
  return src.slice(start, end);
}

Deno.test("§4 upsert_driver_presence: row lock first, single cheap evaluation, owner GUC, write-time guard", async () => {
  const src = await Deno.readTextFile(FAST_PATH);
  const up = fnBody(src, "upsert_driver_presence");

  // drivers row locked before any presence write (same order as go_online/go_offline)
  const lockIdx = up.indexOf("FROM public.drivers WHERE id = p_driver_id FOR NO KEY UPDATE");
  const insertIdx = up.indexOf("INSERT INTO public.driver_presence");
  assert(lockIdx > 0 && insertIdx > lockIdx, "drivers FOR NO KEY UPDATE must precede the presence upsert");

  // one evaluation through the cheap evaluator, never the legacy full assert
  assertStringIncludes(up, "public.evaluate_presence_online_eligibility(");
  assertEquals(up.includes("assert_driver_presence_online_eligible("), false);

  // offline-intent samples spend no evaluation
  assertStringIncludes(up, "IF COALESCE(v_driver.driver_online_intent, false) THEN\n    v_eligible := public.evaluate_presence_online_eligibility(");

  // London-day stamp written on the presence row only after a full check
  assertStringIncludes(up, "v_today := public.driver_compliance_today_london();");
  assertStringIncludes(up, "CASE WHEN v_doc_full_check THEN v_today ELSE NULL END");
  assertStringIncludes(up, "eligibility_revalidated_on = CASE\n      WHEN v_doc_full_check THEN v_today");

  // cache divergence self-heals through the canonical recalculation routine
  assertStringIncludes(up, "PERFORM public.recalculate_driver_documents_approved_internal(p_driver_id);");

  // trigger dedupe: owner GUC set before the presence write and cleared after the drivers write
  const gucSet = up.indexOf("set_config('onecab.presence_sync_owner', p_driver_id::text, true)");
  const gucClear = up.indexOf("set_config('onecab.presence_sync_owner', '', true)");
  assert(gucSet > 0 && gucSet < insertIdx, "owner GUC must be set before the presence upsert");
  assert(gucClear > up.indexOf("UPDATE public.drivers SET"), "owner GUC must be cleared after the drivers write");

  // write-time guard
  assertStringIncludes(up, "is_online = (\n      v_effective_online\n      AND COALESCE(driver_online_intent, false) = true");
  assertStringIncludes(up, "AND COALESCE(documents_approved, false) = true");

  // ownership hardening preserved (no admin bypass), legacy status guards preserved
  assertStringIncludes(up, "IF auth.role() <> 'service_role'\n     AND auth.uid() IS DISTINCT FROM v_driver.user_id\n  THEN");
  assertEquals(up.includes("p.role = 'admin'"), false);
  assertStringIncludes(up, "USE_DRIVER_REQUEST_GO_OFFLINE");
  assertStringIncludes(up, "USE_DRIVER_REQUEST_GO_ONLINE");
  assertStringIncludes(up, "v_liveness_has_fresh_location :=");
});

Deno.test("§4 evaluator keeps every static / vehicle / identity gate and bounds the document check to one London day", async () => {
  const src = await Deno.readTextFile(FAST_PATH);
  const ev = fnBody(src, "evaluate_presence_online_eligibility");
  for (const code of [
    "DRIVER_NOT_FOUND",
    "DRIVER_NOT_APPROVED",
    "DRIVER_ACCOUNT_DISABLED",
    "PHONE_UNVERIFIED",
    "DRIVER_SERVICE_AREA_NOT_ASSIGNED",
    "VEHICLE_CHANGE_PENDING",
    "VEHICLE_NOT_APPROVED",
    "IDENTITY_VERIFICATION_REQUIRED",
  ]) {
    assertStringIncludes(ev, `'${code}'`);
  }
  assertStringIncludes(ev, "IF COALESCE(p_driver.documents_approved, false) = true\n     AND p_revalidated_on IS NOT NULL\n     AND p_today IS NOT NULL\n     AND p_revalidated_on = p_today");
  assertStringIncludes(ev, "public.get_driver_document_eligibility_internal(p_driver.id)");
  assertStringIncludes(ev, "public.get_driver_identity_verification_gate(p_driver.id)");
  assertStringIncludes(ev, "STABLE SECURITY DEFINER");
  // internal only — no client EXECUTE
  assertStringIncludes(src, "REVOKE ALL ON FUNCTION public.evaluate_presence_online_eligibility(public.drivers, date, date) FROM authenticated;");
  assertStringIncludes(src, "REVOKE ALL ON FUNCTION public.evaluate_presence_online_eligibility(public.drivers, date, date) FROM anon;");
  assertEquals(/GRANT EXECUTE ON FUNCTION public\.evaluate_presence_online_eligibility/.test(src), false);
});

Deno.test("§4 trigger keeps protecting every other writer; follow-up UPDATE in submit is owner-scoped; cache gaps closed", async () => {
  const src = await Deno.readTextFile(FAST_PATH);
  const trg = fnBody(src, "sync_driver_online_from_presence");
  assertStringIncludes(trg, "IF COALESCE(current_setting('onecab.presence_sync_owner', true), '') = NEW.driver_id::text THEN\n    RETURN NEW;");
  assertStringIncludes(trg, "public.assert_driver_presence_online_eligible(NEW.driver_id)");
  // presence → drivers in a trigger must never wait on a drivers row held by an RPC (deadlock class)
  assertStringIncludes(trg, "WHERE id = NEW.driver_id\n  FOR NO KEY UPDATE SKIP LOCKED;");

  const sub = fnBody(src, "submit_driver_location_sample");
  const seqUpdate = sub.indexOf("location_sequence = COALESCE(p_location_sequence, location_sequence)");
  const ownerSet = sub.indexOf("set_config('onecab.presence_sync_owner', p_driver_id::text, true)");
  const ownerClear = sub.indexOf("set_config('onecab.presence_sync_owner', '', true)");
  assert(ownerSet > 0 && ownerSet < seqUpdate && ownerClear > seqUpdate, "sequence UPDATE must be wrapped by the owner GUC");
  // trip mirroring and diagnostics unchanged
  assertStringIncludes(sub, "INSERT INTO public.trip_driver_live_location AS tdll");
  assertStringIncludes(sub, "EXCLUDED.gps_recorded_at >= tdll.gps_recorded_at");

  // vehicle + service-area transitions recalculate the trusted flag immediately
  assertStringIncludes(src, "AFTER INSERT OR DELETE OR UPDATE OF driver_id, operational_status\n  ON public.vehicles");
  assertStringIncludes(src, "AFTER UPDATE OF service_area_id ON public.drivers");
  assertStringIncludes(src, "ADD COLUMN IF NOT EXISTS eligibility_revalidated_on date");
});

Deno.test("§5 expire_stale_drivers: shared predicate, singleton, drivers-first SKIP LOCKED, eligibility only for repair", async () => {
  const src = await Deno.readTextFile(SWEEP);
  const hw = fnBody(src, "expire_stale_drivers_has_work");
  const sweep = fnBody(src, "expire_stale_drivers");
  const action = fnBody(src, "presence_sweep_action");

  assertStringIncludes(hw, "public.presence_sweep_action(d, dp, p_ttl_seconds) IS NOT NULL");
  assertStringIncludes(sweep, "public.presence_sweep_action(d, dp, v_ttl_s) IS NOT NULL");
  // has_work no longer keys on columns the sweep never writes
  assertEquals(hw.includes("socket_connected"), false);
  assertEquals(action.includes("socket_connected"), false);
  assertEquals(action.includes("last_offline_at IS NULL"), false);

  assertStringIncludes(sweep, "pg_try_advisory_xact_lock(hashtext('public.expire_stale_drivers'))");
  assertStringIncludes(sweep, "FOR NO KEY UPDATE OF d SKIP LOCKED");
  assertStringIncludes(sweep, "GREATEST(p_ttl_seconds, 45)");
  // eligibility only inside the 'repair' branch, through the cheap evaluator
  assertEquals(sweep.includes("assert_driver_presence_online_eligible("), false);
  const repairIdx = sweep.indexOf("ELSIF r.action = 'repair' THEN");
  const evalIdx = sweep.indexOf("public.evaluate_presence_online_eligibility(");
  const staleIdx = sweep.indexOf("ELSIF r.action = 'stale' THEN");
  assert(repairIdx > 0 && evalIdx > repairIdx && evalIdx < staleIdx, "evaluator must be called only in the repair branch");
  // stale semantics preserved: degraded + is_online=false, intent untouched
  assertStringIncludes(sweep, "SET presence_health = 'degraded', updated_at = v_now");
  assertEquals(/SET\s+driver_online_intent\s*=/.test(sweep), false);
  assertEquals(sweep.includes("current_trip_id ="), false);
  // sweep owns is_online for touched rows
  assertStringIncludes(sweep, "set_config('onecab.presence_sync_owner', r.driver_id::text, true)");
  assertStringIncludes(sweep, "set_config('onecab.presence_sync_owner', '', true)");
});

Deno.test("§6 record_driver_location_publish_diag: problems always kept, healthy Driver rows sampled, customer untouched", async () => {
  const src = await Deno.readTextFile(DIAG);
  const fn = fnBody(src, "record_driver_location_publish_diag");
  assertStringIncludes(fn, "v_result IN ('rejected', 'failed')");
  assertStringIncludes(fn, "(FAILED|EXCEPTION|REJECTED|SKIPPED|MISMATCH|REQUIRED|NO_ONLINE_TARGET|STALE|OUT_OF_ORDER|ERROR|EMPTY|QUEUED)");
  assertStringIncludes(fn, "? 'client_sampled'");
  assertStringIncludes(fn, "? 'suppressed_repeats'");
  assertStringIncludes(fn, "IF v_origin IN ('rpc', 'driver_client')\n     AND NOT v_problem\n     AND NOT v_client_sampled\n     AND NOT COALESCE(p_location_sequence % 20 = 0, random() < 0.05)\n  THEN\n    RETURN NULL;");
  // security / attribution rules preserved verbatim
  assertStringIncludes(fn, "RAISE EXCEPTION 'TRIP_ACCESS_DENIED'");
  assertStringIncludes(fn, "RAISE EXCEPTION 'DRIVER_ID_MISMATCH'");
  assertStringIncludes(fn, "jsonb_build_object('claimed_driver_id', p_driver_id)");
  assertStringIncludes(fn, "RAISE LOG 'record_driver_location_publish_diag failed: %', SQLERRM;");
});

Deno.test("rollbacks exist for all three migrations", async () => {
  for (const name of [
    "rollback_20270310170000_presence_location_eligibility_fast_path.sql",
    "rollback_20270310171000_expire_stale_drivers_single_pass.sql",
    "rollback_20270310172000_location_publish_diag_server_sampling.sql",
  ]) {
    const txt = await Deno.readTextFile(new URL(`../../migrations/rollback/${name}`, import.meta.url));
    assertStringIncludes(txt, "BEGIN;");
    assertStringIncludes(txt, "COMMIT;");
  }
});
