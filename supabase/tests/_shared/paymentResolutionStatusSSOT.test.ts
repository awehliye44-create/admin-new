import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  applyPaymentResolutionStatusToPatch,
  resolveAuthoritativePaymentResolutionStatus,
} from "../../functions/_shared/paymentResolutionStatusSSOT.ts";

Deno.test("MK-261210-001 scenario: incremental auth success + FULLY_CAPTURED advances ADDITIONAL_AUTHORISATION_PENDING -> FINANCIAL_COMPLETION", () => {
  const res = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: "ADDITIONAL_AUTHORISATION_PENDING",
    existingStatus: "authorised",
    nextStatus: "captured",
    nextProviderState: "COMPLETED",
    nextCaptureConfirmationState: "FULLY_CAPTURED",
    proposedResolutionStatus: "ADDITIONAL_AUTHORISATION_PENDING",
    capturedConfirmedPence: 3316,
    payablePence: 3316,
  });

  assertEquals(res.payment_resolution_status, "FINANCIAL_COMPLETION");
  assertEquals(res.recovery_required, false);
  assertEquals(res.regressed_blocked, true);
});

Deno.test("Incremental auth genuine decline + safe partial capture preserves PAYMENT_RECOVERY_REQUIRED", () => {
  const res = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: "ADDITIONAL_AUTHORISATION_PENDING",
    existingStatus: "authorised",
    nextStatus: "captured",
    nextProviderState: "COMPLETED",
    nextCaptureConfirmationState: "PARTIALLY_CAPTURED",
    proposedResolutionStatus: "PAYMENT_RECOVERY_REQUIRED",
    capturedConfirmedPence: 3260,
    payablePence: 3316,
    recoveryRequired: true,
  });

  assertEquals(res.payment_resolution_status, "PAYMENT_RECOVERY_REQUIRED");
  assertEquals(res.recovery_required, true);
  assertEquals(res.regressed_blocked, false);
});

Deno.test("Partial capture without shortfall recovery transitions to PARTIALLY_CAPTURED (never stays ADDITIONAL_AUTHORISATION_PENDING)", () => {
  const res = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: "ADDITIONAL_AUTHORISATION_PENDING",
    nextStatus: "captured",
    nextProviderState: "COMPLETED",
    nextCaptureConfirmationState: "PARTIALLY_CAPTURED",
    proposedResolutionStatus: "ADDITIONAL_AUTHORISATION_PENDING",
    capturedConfirmedPence: 2500,
    payablePence: 3000,
    recoveryRequired: false,
  });

  assertEquals(res.payment_resolution_status, "PARTIALLY_CAPTURED");
  assertEquals(res.regressed_blocked, true);
});

Deno.test("Duplicate / delayed webhook or capture retry CANNOT regress FINANCIAL_COMPLETION back to pending", () => {
  for (const staleProposal of [
    "ADDITIONAL_AUTHORISATION_PENDING",
    "CAPTURE_PENDING",
    "INITIAL_AUTHORISED",
    "PAYMENT_RECOVERY_REQUIRED",
  ]) {
    const res = resolveAuthoritativePaymentResolutionStatus({
      existingResolutionStatus: "FINANCIAL_COMPLETION",
      existingStatus: "captured",
      existingCaptureConfirmationState: "FULLY_CAPTURED",
      nextStatus: "captured",
      proposedResolutionStatus: staleProposal,
    });
    assertEquals(res.payment_resolution_status, "FINANCIAL_COMPLETION");
    assertEquals(res.recovery_required, false);
    assertEquals(res.regressed_blocked, true);
  }
});

Deno.test("Full hold release (zero charge) transitions to FINANCIAL_COMPLETION and clears recovery_required", () => {
  const res = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: "ADDITIONAL_AUTHORISATION_PENDING",
    existingStatus: "authorised",
    nextStatus: "released",
    proposedResolutionStatus: "ADDITIONAL_AUTHORISATION_PENDING",
  });

  assertEquals(res.payment_resolution_status, "FINANCIAL_COMPLETION");
  assertEquals(res.recovery_required, false);
  assertEquals(res.regressed_blocked, true);
});

Deno.test("Refund / reversal / dispute after FINANCIAL_COMPLETION are never suppressed", () => {
  const refunded = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: "FINANCIAL_COMPLETION",
    existingStatus: "captured",
    nextStatus: "refunded",
    nextProviderState: "REFUNDED",
    proposedResolutionStatus: "REFUNDED",
  });
  assertEquals(refunded.payment_resolution_status, "REFUNDED");
  assertEquals(refunded.recovery_required, false);
  assertEquals(refunded.regressed_blocked, false);

  const disputed = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: "FINANCIAL_COMPLETION",
    existingStatus: "captured",
    nextStatus: "captured",
    proposedResolutionStatus: "DISPUTED",
  });
  assertEquals(disputed.payment_resolution_status, "DISPUTED");
  assertEquals(disputed.regressed_blocked, false);
});

Deno.test("Residual hold release after partial capture transitions to REMAINDER_RELEASED and blocks pending regression", () => {
  const first = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: "PARTIALLY_CAPTURED",
    existingStatus: "captured",
    nextStatus: "captured",
    remainderReleased: true,
    proposedResolutionStatus: "CAPTURE_PENDING",
  });
  assertEquals(first.payment_resolution_status, "REMAINDER_RELEASED");
  assertEquals(first.regressed_blocked, true);

  const second = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: "REMAINDER_RELEASED",
    existingStatus: "captured",
    nextStatus: "captured",
    proposedResolutionStatus: "ADDITIONAL_AUTHORISATION_PENDING",
  });
  assertEquals(second.payment_resolution_status, "REMAINDER_RELEASED");
  assertEquals(second.regressed_blocked, true);
});

Deno.test("applyPaymentResolutionStatusToPatch strips stale ADDITIONAL_AUTHORISATION_PENDING on FULLY_CAPTURED patch", () => {
  const patched = applyPaymentResolutionStatusToPatch(
    {
      status: "captured",
      provider_state: "COMPLETED",
      capture_confirmation_state: "FULLY_CAPTURED",
      capture_confirmed_pence: 3316,
      payment_resolution_status: "ADDITIONAL_AUTHORISATION_PENDING",
    },
    {
      payment_resolution_status: "ADDITIONAL_AUTHORISATION_PENDING",
      status: "authorised",
    },
    { capturedConfirmedPence: 3316, payablePence: 3316 },
  );

  assertEquals(patched.payment_resolution_status, "FINANCIAL_COMPLETION");
  assertEquals(patched.recovery_required, false);
});

Deno.test("Historical reconciliation migration lock: strictly scoped to provider-confirmed FULLY_CAPTURED rows with zero side effects", async () => {
  const sql = await Deno.readTextFile(
    new URL(
      "../../migrations/20270310202000_reconcile_stale_payment_resolution_status.sql",
      import.meta.url,
    ),
  );
  assert(sql.includes("payment_resolution_status = 'FINANCIAL_COMPLETION'"));
  assert(sql.includes("ps.status = 'captured'"));
  assert(sql.includes("ps.capture_confirmation_state = 'FULLY_CAPTURED'"));
  assert(sql.includes("ps.payment_resolution_status = 'ADDITIONAL_AUTHORISATION_PENDING'"));
  assert(sql.includes("t.final_fare_pence"));
  assert(sql.includes("public.customer_receivables"));
  assert(!/\bDELETE\b/i.test(sql));
  assert(!/wallet_ledger|payout|revolut/i.test(sql.replace(/--.*/g, "")));
});
