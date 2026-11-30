/**
 * CN1 — Customer trip_cancelled must use durable persist+deliver, not legacy void notify.
 * Run: deno test --allow-read supabase/tests/_shared/customerTripCancelCn1Lock.test.ts
 */
import { assert, assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(new URL(rel, import.meta.url));
}

Deno.test("shouldNotifyCustomerOfTripCancel policy", async () => {
  const { shouldNotifyCustomerOfTripCancel } = await import(
    "../../functions/_shared/customerLifecycleNotifyDurable.ts"
  );
  assertEquals(
    shouldNotifyCustomerOfTripCancel({ actor: "admin" }).notify,
    true,
  );
  assertEquals(
    shouldNotifyCustomerOfTripCancel({ actor: "customer" }).notify,
    false,
  );
  assertEquals(
    shouldNotifyCustomerOfTripCancel({
      actor: "admin",
      rematchSearching: true,
    }).notify,
    false,
  );
});

Deno.test("cancel producers use CN1 cancel persist helpers", async () => {
  const files = [
    "../../functions/admin-trip-actions/index.ts",
    "../../functions/admin-cancel-trip-negotiation/index.ts",
    "../../functions/cancel-trip/index.ts",
    "../../functions/stop-workflow/lib/driverTripCancel.ts",
    "../../functions/admin-scheduled-ride-action/index.ts",
    "../../functions/late-cancellation-check/index.ts",
    "../../functions/decline-offer/index.ts",
    "../../functions/pickup-no-show/index.ts",
    "../../functions/_shared/dispatchOrchestrator.ts",
    "../../functions/_shared/paymentGateBlockedResolutionSSOT.ts",
    "../../functions/_shared/customerTripLifecycleNotify.ts",
  ];
  for (const rel of files) {
    const src = await read(rel);
    const usesCn1 =
      src.includes("persistAndDeliverCustomerTripCancelled") ||
      src.includes("persistCustomerTripCancelledForAsyncDeliver");
    assert(usesCn1, `${rel} must use CN1 cancel helper`);
    // No legacy void cancel notify remaining in these files.
    const legacyCancel = /notifyCustomerTripLifecycle\([\s\S]{0,180}trip_cancelled/;
    assert(
      !legacyCancel.test(src),
      `${rel} still has legacy trip_cancelled notifyCustomerTripLifecycle`,
    );
  }
});

Deno.test("admin + cancel-trip persist cancel intent on commit path", async () => {
  for (const rel of [
    "../../functions/admin-trip-actions/index.ts",
    "../../functions/cancel-trip/index.ts",
  ]) {
    const src = await read(rel);
    assertStringIncludes(src, "persistCustomerTripCancelledForAsyncDeliver");
    // Must not wrap the whole persist+deliver in background (intent lost if worker dies).
    assert(
      !/scheduleEdgeBackground\(\s*async\s*\(\)\s*=>\s*\{[\s\S]{0,120}persistAndDeliverCustomerTripCancelled/
        .test(src),
      `${rel} must not background the whole CN1 persist`,
    );
    assertStringIncludes(src, "cn1_deliver");
  }
});
