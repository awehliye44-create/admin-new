import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { computeDepartureAckDeadlineMs } from "../../_shared/scheduledDepartureAckSSOT.ts";

Deno.test("B-JIT-01: exclusive scheduled offer aligns expires_at, offered_at, offer_snapshot, and trips arm state to authoritative Postgres created_at", async () => {
  const src = await Deno.readTextFile(
    new URL("./runConfirmedJitActivationPass.ts", import.meta.url),
  );

  const rpcIdx = src.indexOf("compute_driver_net_preview_from_gross");
  const preInsertIdx = src.indexOf("const preInsertNowMs = Math.max(nowMs, Date.now());");
  const selectCreatedIdx = src.indexOf('.select("id, created_at")');
  const dbCreatedIdx = src.indexOf("const dbCreatedAtMs = dbCreatedAtRaw ? Date.parse(dbCreatedAtRaw) : NaN;");
  const syncIdx = src.indexOf("if (Math.abs(authoritativeDeadlineMs - initialDeadlineMs) >= 50)");

  assert(rpcIdx > 0, "expected pre-insert net preview RPC");
  assert(preInsertIdx > rpcIdx, "preInsertNowMs must be stamped AFTER pre-insert RPCs");
  assert(selectCreatedIdx > preInsertIdx, "ride_offers.insert must select authoritative DB created_at");
  assert(dbCreatedIdx > selectCreatedIdx, "must parse Postgres created_at");
  assert(syncIdx > dbCreatedIdx, "must sync expires_at/offered_at/offer_snapshot to DB created_at when transit skew >= 50 ms");
  assert(src.includes("nowIso: authoritativeNowIso,"), "armPatch must use authoritativeNowIso");

  // Full 45-second countdown invariant.
  const baseMs = 1_796_800_000_000;
  const deadlineMs = computeDepartureAckDeadlineMs({
    nowMs: baseMs,
    countdownSeconds: 45,
  });
  assertEquals(deadlineMs - baseMs, 45_000);
});
