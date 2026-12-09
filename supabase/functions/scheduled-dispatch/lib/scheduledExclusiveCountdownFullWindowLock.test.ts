import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { computeDepartureAckDeadlineMs } from "../../_shared/scheduledDepartureAckSSOT.ts";

Deno.test("B-JIT-01: exclusive scheduled offer uses atomic DB-side RPC with single Postgres timestamp and safe deploy-order fallback", async () => {
  const src = await Deno.readTextFile(
    new URL("./runConfirmedJitActivationPass.ts", import.meta.url),
  );
  const migrationSql = await Deno.readTextFile(
    new URL(
      "../../../migrations/20261209170000_arm_scheduled_exclusive_activation_atomic_rpc.sql",
      import.meta.url,
    ),
  );

  // 1) Preferred atomic RPC path locks trips FOR UPDATE before inserting ride_offers
  //    and stamps ONE authoritative clock_timestamp() for created_at, offered_at,
  //    expires_at, offer_snapshot.expires_at, and trips arm timestamps.
  assert(
    src.includes('"arm_scheduled_exclusive_activation"'),
    "runConfirmedJitActivationPass must invoke arm_scheduled_exclusive_activation atomic RPC",
  );
  assert(
    migrationSql.includes("CREATE OR REPLACE FUNCTION public.arm_scheduled_exclusive_activation"),
    "atomic migration must define public.arm_scheduled_exclusive_activation",
  );
  const forUpdateIdx = migrationSql.indexOf("FOR UPDATE");
  const tripsUpdateIdx = migrationSql.indexOf("UPDATE public.trips");
  const offerInsertIdx = migrationSql.indexOf("INSERT INTO public.ride_offers");
  assert(forUpdateIdx > 0, "atomic RPC must lock trips row FOR UPDATE");
  assert(
    tripsUpdateIdx > forUpdateIdx,
    "atomic RPC must arm trips AFTER validating locked CAS predicates",
  );
  assert(
    offerInsertIdx > tripsUpdateIdx,
    "atomic RPC must insert ride_offers AFTER trips is armed inside the same transaction so AFTER INSERT triggers/Realtime never see unarmed state or phantom offers",
  );
  assert(
    migrationSql.includes("v_now := clock_timestamp();") &&
      migrationSql.includes("v_expires_at := v_now + make_interval(secs => v_countdown);"),
    "atomic RPC must compute expires_at from a single DB clock_timestamp()",
  );
  assert(
    migrationSql.includes("REVOKE ALL ON FUNCTION public.arm_scheduled_exclusive_activation") &&
      migrationSql.includes("TO service_role;"),
    "atomic RPC must be restricted to service_role",
  );

  // 2) Deploy-order fallback preserves DB created_at alignment and checks alignment UPDATE error.
  const rpcIdx = src.indexOf("compute_driver_net_preview_from_gross");
  const preInsertIdx = src.indexOf("const preInsertNowMs = Math.max(nowMs, Date.now());");
  const selectCreatedIdx = src.indexOf('.select("id, created_at")');
  const dbCreatedIdx = src.indexOf("const dbCreatedAtMs = dbCreatedAtRaw ? Date.parse(dbCreatedAtRaw) : NaN;");
  const syncIdx = src.indexOf("if (Math.abs(authoritativeDeadlineMs - initialDeadlineMs) >= 50)");

  assert(rpcIdx > 0, "expected pre-insert net preview RPC");
  assert(preInsertIdx > rpcIdx, "preInsertNowMs must be stamped AFTER pre-insert RPCs");
  assert(selectCreatedIdx > preInsertIdx, "fallback ride_offers.insert must select authoritative DB created_at");
  assert(dbCreatedIdx > selectCreatedIdx, "fallback must parse Postgres created_at");
  assert(syncIdx > dbCreatedIdx, "fallback must sync expires_at/offered_at/offer_snapshot to DB created_at");
  assert(src.includes("const { error: alignErr } = await supabase"), "fallback alignment UPDATE must check error");
  assert(src.includes("nowIso: authoritativeNowIso,"), "fallback armPatch must use authoritativeNowIso");

  // 3) Full 45-second countdown invariant.
  const baseMs = 1_796_800_000_000;
  const deadlineMs = computeDepartureAckDeadlineMs({
    nowMs: baseMs,
    countdownSeconds: 45,
  });
  assertEquals(deadlineMs - baseMs, 45_000);
});
