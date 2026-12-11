import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildSweepCompletedHealPatch } from "../../functions/sweep-revolut-stale-holds/lib/sweepCompletedHealProjectionSSOT.ts";

const NOW = "2026-12-10T21:30:05.410Z";

Deno.test("sweep_completed_heal: full capture with zero shortfall & zero receivables -> FULLY_CAPTURED + FINANCIAL_COMPLETION (MK-261210-002)", () => {
  const res = buildSweepCompletedHealPatch({
    confirmedCapturePence: 3250,
    payablePence: 3250,
    hasOpenReceivable: false,
    nowIso: NOW,
  });
  assertEquals(res.shortfallPence, 0);
  assertEquals(res.patch.capture_confirmed_pence, 3250);
  assertEquals(res.patch.capture_confirmation_state, "FULLY_CAPTURED");
  assertEquals(res.patch.payment_resolution_status, "FINANCIAL_COMPLETION");
  assertEquals(res.patch.recovery_required, false);
});

Deno.test("sweep_completed_heal: full capture including customer tip -> FULLY_CAPTURED + FINANCIAL_COMPLETION", () => {
  const res = buildSweepCompletedHealPatch({
    confirmedCapturePence: 3550,
    payablePence: 3550, // 3250 fare + 300 tip
    hasOpenReceivable: false,
    nowIso: NOW,
  });
  assertEquals(res.shortfallPence, 0);
  assertEquals(res.patch.capture_confirmed_pence, 3550);
  assertEquals(res.patch.capture_confirmation_state, "FULLY_CAPTURED");
  assertEquals(res.patch.payment_resolution_status, "FINANCIAL_COMPLETION");
  assertEquals(res.patch.recovery_required, false);
});

Deno.test("sweep_completed_heal: partial capture shortfall MUST NOT stamp FULLY_CAPTURED or FINANCIAL_COMPLETION", () => {
  const res = buildSweepCompletedHealPatch({
    confirmedCapturePence: 2800,
    payablePence: 3250,
    hasOpenReceivable: false,
    nowIso: NOW,
  });
  assertEquals(res.shortfallPence, 450);
  assertEquals(res.patch.capture_confirmed_pence, 2800);
  assertEquals(res.patch.capture_confirmation_state, "PARTIALLY_CAPTURED");
  assertEquals(res.patch.payment_resolution_status, "PAYMENT_RECOVERY_REQUIRED");
  assertEquals(res.patch.recovery_required, true);
});

Deno.test("sweep_completed_heal: unknown payablePence MUST NOT unconditionally stamp FULLY_CAPTURED or FINANCIAL_COMPLETION", () => {
  const res = buildSweepCompletedHealPatch({
    confirmedCapturePence: 3250,
    payablePence: null,
    hasOpenReceivable: false,
    nowIso: NOW,
  });
  assertEquals(res.patch.capture_confirmation_state, "PARTIALLY_CAPTURED");
  assertEquals(res.patch.payment_resolution_status, "PARTIALLY_CAPTURED");
});

Deno.test("sweep_completed_heal: open customer receivable blocks FINANCIAL_COMPLETION", () => {
  const res = buildSweepCompletedHealPatch({
    confirmedCapturePence: 3250,
    payablePence: 3250,
    hasOpenReceivable: true,
    nowIso: NOW,
  });
  assertEquals(res.patch.capture_confirmation_state, "FULLY_CAPTURED");
  assertEquals(res.patch.payment_resolution_status, "PAYMENT_RECOVERY_REQUIRED");
  assertEquals(res.patch.recovery_required, true);
});

Deno.test("sweep_completed_heal: preserves REFUNDED and DISPUTED precedence", () => {
  const refunded = buildSweepCompletedHealPatch({
    confirmedCapturePence: 3250,
    payablePence: 3250,
    refundedAmountPence: 500,
    nowIso: NOW,
  });
  assertEquals(refunded.patch.payment_resolution_status, "REFUNDED");
  assertEquals(refunded.patch.recovery_required, false);

  const disputed = buildSweepCompletedHealPatch({
    confirmedCapturePence: 3250,
    payablePence: 3250,
    existingResolutionStatus: "DISPUTED",
    nowIso: NOW,
  });
  assertEquals(disputed.patch.payment_resolution_status, "DISPUTED");
  assertEquals(disputed.patch.recovery_required, false);
});
