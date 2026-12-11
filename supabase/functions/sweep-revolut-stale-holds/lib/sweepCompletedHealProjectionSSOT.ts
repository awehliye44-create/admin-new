/**
 * Authoritative financial projection helper for `sweep_completed_heal`
 * (and any provider-confirmed COMPLETED capture heal path).
 *
 * Never stamps `FULLY_CAPTURED` or `FINANCIAL_COMPLETION` solely because the
 * provider order state is `COMPLETED`: compares confirmed captured minor units
 * against authoritative payable minor units, existing refunds/disputes, and
 * outstanding customer recovery obligations.
 */
import {
  resolveAuthoritativePaymentResolutionStatus,
} from "../../_shared/paymentResolutionStatusSSOT.ts";

export interface SweepCompletedHealProjectionInput {
  /** Provider-confirmed captured amount in minor units (pence). Must be > 0. */
  confirmedCapturePence: number;
  /** Authoritative payable amount (fare + eligible tip) in minor units. */
  payablePence: number | null;
  /** Existing payment_sessions row fields (if present). */
  existingStatus?: string | null;
  existingProviderState?: string | null;
  existingResolutionStatus?: string | null;
  existingCaptureConfirmationState?: string | null;
  refundedAmountPence?: number | null;
  disputed?: boolean;
  /** Whether an open/unsettled customer receivable or recovery obligation exists for this trip. */
  hasOpenReceivable?: boolean;
  existingRecoveryRequired?: boolean;
  nowIso: string;
}

export interface SweepCompletedHealProjectionResult {
  patch: {
    status: "captured";
    provider_state: "COMPLETED";
    captured_amount_pence: number;
    capture_confirmed_pence: number;
    capture_confirmation_state: "FULLY_CAPTURED" | "PARTIALLY_CAPTURED";
    payment_resolution_status: string | null;
    recovery_required: boolean;
    captured_at: string;
    provider_state_verified_at: string;
    provider_state_verified_by: "sweep_completed_heal";
    updated_at: string;
  };
  shortfallPence: number;
}

export function buildSweepCompletedHealPatch(
  input: SweepCompletedHealProjectionInput,
): SweepCompletedHealProjectionResult {
  const confirmed = Math.max(0, Math.round(Number(input.confirmedCapturePence ?? 0)));
  const payable = input.payablePence != null && Number.isFinite(input.payablePence) && input.payablePence > 0
    ? Math.round(input.payablePence)
    : null;
  const refunded = Math.max(0, Math.round(Number(input.refundedAmountPence ?? 0)));
  const shortfallPence = payable != null ? Math.max(0, payable - confirmed) : 0;

  const isFullyCovered = payable != null && confirmed >= payable;
  const captureConfirmationState: "FULLY_CAPTURED" | "PARTIALLY_CAPTURED" =
    isFullyCovered ? "FULLY_CAPTURED" : "PARTIALLY_CAPTURED";

  const hasRefund = refunded > 0
    || String(input.existingStatus ?? "").toLowerCase() === "refunded"
    || String(input.existingProviderState ?? "").toUpperCase() === "REFUNDED";
  const isDisputed = input.disputed === true
    || String(input.existingResolutionStatus ?? "").toUpperCase() === "DISPUTED";

  const recoveryRequired = !isDisputed && !hasRefund && (
    shortfallPence > 0
    || input.hasOpenReceivable === true
    || (input.existingRecoveryRequired === true && !isFullyCovered)
  );

  // Preserve terminal refund/dispute precedence; otherwise delegate to SSOT.
  const effectiveStatus = hasRefund ? "refunded" : "captured";
  const resolved = resolveAuthoritativePaymentResolutionStatus({
    existingStatus: input.existingStatus ?? null,
    existingResolutionStatus: input.existingResolutionStatus ?? null,
    existingCaptureConfirmationState: input.existingCaptureConfirmationState ?? null,
    nextStatus: effectiveStatus,
    nextProviderState: hasRefund ? "REFUNDED" : "COMPLETED",
    nextCaptureConfirmationState: captureConfirmationState,
    proposedResolutionStatus: isDisputed
      ? "DISPUTED"
      : recoveryRequired
      ? "PAYMENT_RECOVERY_REQUIRED"
      : null,
    capturedConfirmedPence: confirmed,
    payablePence: payable,
    recoveryRequired,
  });

  // Never falsely mark FINANCIAL_COMPLETION when an open receivable or shortfall still exists.
  let finalResolution: string | null = resolved.payment_resolution_status;
  if (isDisputed) {
    finalResolution = "DISPUTED";
  } else if (hasRefund) {
    finalResolution = "REFUNDED";
  } else if (recoveryRequired) {
    finalResolution = "PAYMENT_RECOVERY_REQUIRED";
  } else if (captureConfirmationState === "PARTIALLY_CAPTURED") {
    finalResolution = "PARTIALLY_CAPTURED";
  }

  return {
    patch: {
      status: "captured",
      provider_state: "COMPLETED",
      captured_amount_pence: confirmed,
      capture_confirmed_pence: confirmed,
      capture_confirmation_state: captureConfirmationState,
      payment_resolution_status: finalResolution,
      recovery_required: recoveryRequired,
      captured_at: input.nowIso,
      provider_state_verified_at: input.nowIso,
      provider_state_verified_by: "sweep_completed_heal",
      updated_at: input.nowIso,
    },
    shortfallPence,
  };
}
