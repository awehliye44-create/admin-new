import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { computeDepartureAckDeadlineMs } from "../../_shared/scheduledDepartureAckSSOT.ts";

Deno.test("B-JIT-01: exclusive scheduled offer computes created_at, offered_at, and expires_at from the same insertion-time timestamp after pre-insert RPCs", async () => {
  const src = await Deno.readTextFile(
    new URL("./runConfirmedJitActivationPass.ts", import.meta.url),
  );

  const rpcIdx = src.indexOf("compute_driver_net_preview_from_gross");
  const insertNowIdx = src.indexOf("const insertNowMs = Math.max(nowMs, Date.now());");
  const deadlineIdx = src.indexOf("nowMs: insertNowMs,");
  const insertIdx = src.indexOf('.from("ride_offers")\n        .insert({');

  assert(rpcIdx > 0, "expected pre-insert net preview RPC");
  assert(insertNowIdx > rpcIdx, "insertNowMs must be stamped AFTER pre-insert RPCs");
  assert(deadlineIdx > insertNowIdx, "ackDeadlineMs must be computed from insertNowMs");
  assert(insertIdx > deadlineIdx, "ride_offers.insert must use insertion-time expiresAt");

  assert(src.includes("created_at: insertNowIso,"), "created_at must match insertNowIso");
  assert(src.includes("offered_at: insertNowIso,"), "offered_at must match insertNowIso");
  assert(src.includes("expires_at: expiresAt,"), "expires_at must use insertion-time deadline");

  // Full 45-second countdown invariant.
  const baseMs = 1_796_800_000_000;
  const deadlineMs = computeDepartureAckDeadlineMs({
    nowMs: baseMs,
    countdownSeconds: 45,
  });
  assertEquals(deadlineMs - baseMs, 45_000);
});
