/**
 * Lock: stop-workflow Phase 2 — post-canonical notify/audit off Driver critical path.
 *
 * Notifications are NOT removed — scheduleEdgeBackground / waitUntil.
 * Waiting SSOT + payment capture stay on-path.
 *
 * Run: deno test --allow-read supabase/tests/_shared/stopWorkflowPhase2PerfLock.test.ts
 */
import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const stopWorkflowPath = new URL(
  "../../functions/stop-workflow/index.ts",
  import.meta.url,
);
const bgPath = new URL(
  "../../functions/_shared/scheduleEdgeBackground.ts",
  import.meta.url,
);

Deno.test("scheduleEdgeBackground uses EdgeRuntime.waitUntil", async () => {
  const src = await Deno.readTextFile(bgPath);
  assertStringIncludes(src, "EdgeRuntime.waitUntil");
  assertStringIncludes(src, "scheduleEdgeBackground");
});

Deno.test("arrive_pickup moves driver_arrived notify off-path after waiting SSOT", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  assertStringIncludes(src, "scheduleEdgeBackground");
  assertStringIncludes(src, "arrive_pickup_p2");
  assertStringIncludes(src, "tryStartPickupWaiting");
  assertStringIncludes(src, "pickup_waiting_started_at missing after Arrived");
  assertStringIncludes(src, "skipSnapshotRefresh: true");
  // Notify is scheduled in the arrive_pickup_p2 background block (not removed).
  const p2Close = src.indexOf('arrive_pickup_p2');
  assertEquals(p2Close > 0, true);
  assertEquals(src.lastIndexOf("scheduleEdgeBackground", p2Close) > 0, true);
  // CN1 durable kinds (replaces legacy notifyCustomerTripLifecycle event:).
  assertEquals(src.lastIndexOf('kind: "driver_arrived"', p2Close) > 0, true);
});

Deno.test("start_trip keeps waiting finalize on-path; audits+notify off-path", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  assertStringIncludes(src, "finalizePickupWaitingOnStartTrip");
  assertStringIncludes(src, "start_trip_p2");
  assertStringIncludes(src, 'kind: "trip_started"');
  assertStringIncludes(src, "PICKUP_WAITING_FINALIZED");
  const startIdx = src.indexOf("case 'start_trip'");
  const endIdx = src.indexOf("case 'arrive_stop'", startIdx);
  const startBlock = src.slice(startIdx, endIdx > startIdx ? endIdx : startIdx + 22000);
  // RPC path finalizes via finalize_pickup_waiting_and_start_trip; Edge fallback
  // uses finalizePickupWaitingOnStartTrip. Both schedule start_trip_p2 audits.
  assertEquals(startBlock.includes("finalize_pickup_waiting_and_start_trip"), true);
  const finalizeIdx = startBlock.indexOf("finalizePickupWaitingOnStartTrip");
  assertEquals(finalizeIdx > 0, true);
  const fallbackP2Idx = startBlock.indexOf("start_trip_p2", finalizeIdx);
  assertEquals(fallbackP2Idx > finalizeIdx, true);
  // Waiting finalize audits must live inside start_trip_p2 waitUntil, not before mutation return.
  const p2Block = startBlock.slice(
    startBlock.lastIndexOf("scheduleEdgeBackground", fallbackP2Idx),
    fallbackP2Idx + 80,
  );
  assertEquals(p2Block.includes("PICKUP_WAITING_FINALIZED"), true);
});

Deno.test("start_trip attaches in-memory stops on skipSnapshotRefresh (#110 P8)", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  const startIdx = src.indexOf("case 'start_trip'");
  const endIdx = src.indexOf("case 'arrive_stop'", startIdx);
  const startBlock = src.slice(startIdx, endIdx > startIdx ? endIdx : startIdx + 20000);
  // Every start_trip respondOk with skipSnapshotRefresh must include stops.
  let searchFrom = 0;
  let skipCount = 0;
  while (true) {
    const skipAt = startBlock.indexOf("skipSnapshotRefresh: true", searchFrom);
    if (skipAt < 0) break;
    skipCount += 1;
    const windowStart = Math.max(0, skipAt - 600);
    const window = startBlock.slice(windowStart, skipAt);
    assertEquals(
      window.includes("stops:"),
      true,
      `start_trip skipSnapshotRefresh #${skipCount} missing stops:`,
    );
    searchFrom = skipAt + 1;
  }
  assertEquals(skipCount >= 3, true, "expected ≥3 start_trip skipSnapshotRefresh paths");
  // Edge fallback must mutate in-memory pickup/next before returning stops.
  assertEquals(startBlock.includes('pickupStop.status = "completed"'), true);
  assertEquals(startBlock.includes('nextStop.status = "current"'), true);
});

Deno.test("drive_to_next keeps waiting finalize on-path; tap/finalize audits off-path", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  assertStringIncludes(src, "finalizeStopWaitingCharge");
  assertStringIncludes(src, "drive_to_next_p2");
  const driveIdx = src.indexOf("case 'drive_to_next'");
  const driveEnd = src.indexOf("case 'complete_trip'", driveIdx);
  const driveBlock = src.slice(
    driveIdx,
    driveEnd > driveIdx ? driveEnd : driveIdx + 20000,
  );
  const finalizeIdx = driveBlock.indexOf("finalizeStopWaitingCharge");
  const p2Idx = driveBlock.indexOf("drive_to_next_p2");
  assertEquals(finalizeIdx > 0 && p2Idx > finalizeIdx, true);
  const p2Block = driveBlock.slice(
    driveBlock.lastIndexOf("scheduleEdgeBackground", p2Idx),
    p2Idx + 80,
  );
  assertEquals(p2Block.includes("DRIVE_TO_NEXT_TAPPED"), true);
  assertEquals(p2Block.includes("STOP_WAITING_FINALIZED"), true);
});

Deno.test("arrive enrich skips Admin reload when freeze already durable", async () => {
  const waitingCfg = await Deno.readTextFile(
    new URL("../../functions/_shared/waitingAdminConfig.ts", import.meta.url),
  );
  assertStringIncludes(waitingCfg, "resolveFrozenWaitingConfigOrNull");
  const src = await Deno.readTextFile(stopWorkflowPath);
  assertStringIncludes(src, "resolveFrozenWaitingConfigOrNull");
  assertStringIncludes(src, "skipped_admin_reload");
});

Deno.test("lifecycle perf_id + stage durations returned on stop-workflow success", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  assertStringIncludes(src, "createStopWorkflowLifecyclePerfClock");
  assertStringIncludes(src, "lifecycle_perf_durations_ms");
  assertStringIncludes(src, "perf_id");
  assertStringIncludes(src, "CANONICAL_CONFIRMED");
});

Deno.test("arrive_stop + drive_to_next keep notifications via waitUntil", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  assertStringIncludes(src, "arrive_stop_p2");
  assertStringIncludes(src, "drive_to_next_p2");
  assertStringIncludes(src, 'kind: "intermediate_stop_arrived"');
  assertStringIncludes(src, 'kind: "next_leg_started"');
  assertStringIncludes(src, "finalizeStopWaitingCharge");
});

Deno.test("complete_trip does not move payment capture; trip_completed notify off-path", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  assertStringIncludes(src, "complete_trip_p2");
  assertStringIncludes(src, 'kind: "trip_completed"');
  assertStringIncludes(src, "invokeFinalizeTripCapture");
  assertStringIncludes(src, "assertPlatformCollectedCompletionPaymentGate");
  const completeIdx = src.lastIndexOf("case 'complete_trip'");
  const completeBlock = src.slice(completeIdx);
  const captureIdx = completeBlock.indexOf("invokeFinalizeTripCapture");
  // Prefer the labelled P2 waitUntil — avoid comment mentions of complete_trip_p2.
  const notifyBgIdx = completeBlock.lastIndexOf(', "complete_trip_p2"');
  assertEquals(captureIdx > 0 && notifyBgIdx > captureIdx, true);
  // Notify P2 must not await capture; deferred capture uses its own waitUntil label.
  const bgAroundNotify = completeBlock.slice(
    completeBlock.lastIndexOf("scheduleEdgeBackground", notifyBgIdx),
    notifyBgIdx + 500,
  );
  assertEquals(bgAroundNotify.includes("invokeFinalizeTripCapture"), false);
  // Tap audit is P2 with notify after financial durability.
  assertEquals(bgAroundNotify.includes("COMPLETE_TRIP_TAPPED"), true);
  // Between financial success log and waitUntil schedule, no on-path tap audit / persist.
  const successIdx = completeBlock.indexOf('[stop-workflow] COMPLETE_TRIP success');
  const scheduleIdx = completeBlock.lastIndexOf(
    "scheduleEdgeBackground",
    notifyBgIdx,
  );
  assertEquals(successIdx > 0 && scheduleIdx > successIdx, true);
  const betweenSuccessAndBg = completeBlock.slice(successIdx, scheduleIdx);
  assertEquals(betweenSuccessAndBg.includes("COMPLETE_TRIP_TAPPED"), false);
  assertEquals(betweenSuccessAndBg.includes("await writeTripAudit"), false);
  assertEquals(
    betweenSuccessAndBg.includes("await persistCustomerLifecycleNotifyIntent"),
    false,
  );
});

Deno.test("start_trip finalize prefers frozen waiting config without Admin reload", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  const fnStart = src.indexOf("async function finalizePickupWaitingOnStartTrip");
  const fnBlock = src.slice(fnStart, fnStart + 3500);
  assertEquals(fnBlock.includes("resolveFrozenWaitingConfigOrNull"), true);
  assertEquals(fnBlock.includes("loadAdminWaitingConfig"), true);
});

Deno.test("notifications are not removed from stop-workflow", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  for (const kind of [
    "driver_arrived",
    "trip_started",
    "intermediate_stop_arrived",
    "next_leg_started",
    "trip_completed",
  ]) {
    assertStringIncludes(src, `kind: "${kind}"`);
  }
});

Deno.test("shared preamble parallelises trip ∥ stops reads for every CTA", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  assertStringIncludes(src, "const tripReadPromise = supabase");
  assertStringIncludes(src, "const stopsReadPromise = supabase");
  assertStringIncludes(src, 'from("trip_stops")');
  assertStringIncludes(src, "stops_await_start");
  // Stops promise must start before trip await (overlap), then be awaited later.
  const tripPromiseIdx = src.indexOf("const tripReadPromise = supabase");
  const stopsPromiseIdx = src.indexOf("const stopsReadPromise = supabase");
  const tripAwaitIdx = src.indexOf("await tripReadPromise");
  const stopsAwaitIdx = src.indexOf("await stopsReadPromise");
  assertEquals(
    tripPromiseIdx > 0 &&
      stopsPromiseIdx > tripPromiseIdx &&
      tripAwaitIdx > stopsPromiseIdx &&
      stopsAwaitIdx > tripAwaitIdx,
    true,
  );
});

Deno.test("arrive_stop parallelises stop UPDATE ∥ trip destination sync", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  const arriveIdx = src.indexOf("case 'arrive_stop'");
  const driveIdx = src.indexOf("case 'drive_to_next'", arriveIdx);
  const block = src.slice(arriveIdx, driveIdx > arriveIdx ? driveIdx : arriveIdx + 12000);
  assertStringIncludes(block, "Promise.all([");
  assertStringIncludes(block, "syncTripDestinationFields");
  assertStringIncludes(block, 'update({ status: \'current\' as StopStatus, arrived_at: now');
});

Deno.test("complete_trip overlaps payment_gate with waiting finalize + tip setup", async () => {
  const src = await Deno.readTextFile(stopWorkflowPath);
  const completeIdx = src.lastIndexOf("case 'complete_trip'");
  const block = src.slice(completeIdx);
  const gateStart = block.indexOf('stages.mark("payment_gate_start")');
  const waitingStart = block.indexOf("stages.mark('waiting_finalize_start')");
  const gateEnd = block.indexOf('stages.mark("payment_gate_end")');
  const completionWrites = block.indexOf("stages.mark('completion_writes_start')");
  assertEquals(
    gateStart > 0 &&
      waitingStart > gateStart &&
      gateEnd > waitingStart &&
      completionWrites > gateEnd,
    true,
  );
  assertStringIncludes(block, "paymentGatePromise");
  assertStringIncludes(block, "await paymentGatePromise");
});
