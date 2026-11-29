/**
 * #CUST-PAY-1 — AUTHORISED → CANCELLED hold release must advance session;
 * COMPLETED/CAPTURED remain protected from late CANCELLED.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolvePaymentSessionStatusFromProviderWebhook } from "../../functions/_shared/paymentSessionWebhookLifecycleResolver.ts";
import { isRevolutProviderStateRegression } from "../../functions/_shared/revolutProviderStateRankSSOT.ts";

Deno.test("#CUST-PAY-1 AUTHORISED → CANCELLED advances cancelled (same order)", () => {
  assertEquals(isRevolutProviderStateRegression("AUTHORISED", "CANCELLED"), false);
  const r = resolvePaymentSessionStatusFromProviderWebhook({
    currentStatus: "payment_authorised",
    providerState: "CANCELLED",
    purpose: "RIDE_BOOKING",
    priorProviderState: "AUTHORISED",
    incomingProviderOrderId: "6b0bc64b-1021-af1f-abea-d0dc8d4641f8",
    storedProviderOrderId: "6b0bc64b-1021-af1f-abea-d0dc8d4641f8",
  });
  assertEquals(r.decision, "ADVANCE");
  assertEquals(r.nextStatus, "cancelled");
  assertEquals(r.reason, "pre_capture_authorised_hold_cancelled");
});

Deno.test("#CUST-PAY-1 wrong order id conflicts", () => {
  const r = resolvePaymentSessionStatusFromProviderWebhook({
    currentStatus: "payment_authorised",
    providerState: "CANCELLED",
    purpose: "RIDE_BOOKING",
    priorProviderState: "AUTHORISED",
    incomingProviderOrderId: "other-order",
    storedProviderOrderId: "6b0bc64b-1021-af1f-abea-d0dc8d4641f8",
  });
  assertEquals(r.decision, "LIFECYCLE_CONFLICT");
  assertEquals(r.reason, "conflicting_provider_capture_identity");
});

Deno.test("#CUST-PAY-1 webhook ignore gate uses rank ≥ 50 not ≥ 40", () => {
  const webhook = Deno.readTextFileSync(
    new URL("../../functions/revolut-webhook/index.ts", import.meta.url),
  );
  assertEquals(webhook.includes("priorRank(priorProvider) >= 50"), true);
  assertEquals(webhook.includes("#CUST-PAY-1"), true);
  // Must not keep the old AUTHORISED ignore gate.
  assertEquals(/priorRank\(priorProvider\)\s*>=\s*40/.test(webhook), false);
});
