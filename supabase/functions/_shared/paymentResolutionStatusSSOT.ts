/**
 * Canonical monotonic Payment Resolution Status SSOT.
 *
 * Ensures terminal financial states (FULLY_CAPTURED / FINANCIAL_COMPLETION /
 * FULL_RELEASE_ZERO_CHARGE / REFUNDED) advance cleanly from pending pre-capture
 * states (e.g. ADDITIONAL_AUTHORISATION_PENDING after Revolut same-order
 * incremental authorisation) and NEVER regress on duplicate/delayed webhooks,
 * capture retries, or stale caller resolutionFields patches.
 *
 * Pure state-transition resolver — NEVER triggers provider calls, captures,
 * refunds, or wallet/ledger movements.
 */

export type AuthoritativePaymentResolutionStatus =
  | "INITIAL_AUTHORISED"
  | "ADDITIONAL_AUTHORISATION_PENDING"
  | "CAPTURE_PENDING"
  | "PARTIALLY_CAPTURED"
  | "PAYMENT_RECOVERY_REQUIRED"
  | "REMAINDER_RELEASED"
  | "FINANCIAL_COMPLETION"
  | "FAILED"
  | "CANCELLED";

const TERMINAL_RESOLUTION_STATUSES = new Set<string>([
  "FINANCIAL_COMPLETION",
  "REMAINDER_RELEASED",
]);

const PENDING_RESOLUTION_STATUSES = new Set<string>([
  "INITIAL_AUTHORISED",
  "ADDITIONAL_AUTHORISATION_PENDING",
  "CAPTURE_PENDING",
]);

const POST_SETTLEMENT_TRANSITIONS = new Set<string>([
  "REFUNDED",
  "REVERSED",
  "DISPUTED",
  "CHARGEBACK",
]);

function normUpper(value: unknown): string {
  return String(value ?? "").trim().toUpperCase();
}

function normLower(value: unknown): string {
  return String(value ?? "").trim().toLowerCase();
}

export interface PaymentResolutionTransitionInput {
  /** Existing DB payment_resolution_status before this mutation (if known). */
  existingResolutionStatus?: string | null;
  /** Existing DB status before this mutation (if known). */
  existingStatus?: string | null;
  /** Existing DB capture_confirmation_state before this mutation (if known). */
  existingCaptureConfirmationState?: string | null;
  /** Proposed status being written (e.g. 'captured', 'released', 'refunded'). */
  nextStatus?: string | null;
  /** Proposed provider_state (e.g. 'COMPLETED', 'CAPTURED', 'REFUNDED', 'CANCELLED'). */
  nextProviderState?: string | null;
  /** Proposed capture_confirmation_state ('FULLY_CAPTURED', 'PARTIALLY_CAPTURED', etc.). */
  nextCaptureConfirmationState?: string | null;
  /** Proposed payment_resolution_status from caller patch / fare plan. */
  proposedResolutionStatus?: string | null;
  /** Confirmed captured amount in pence (provider-verified). */
  capturedConfirmedPence?: number | null;
  /** Payable / final required amount in pence. */
  payablePence?: number | null;
  /** Whether a remainder hold release has been confirmed. */
  remainderReleased?: boolean;
  /** Whether shortfall recovery is explicitly required after a genuine partial capture. */
  recoveryRequired?: boolean | null;
}

export interface PaymentResolutionTransitionResult {
  payment_resolution_status: string | null;
  recovery_required?: boolean;
  regressed_blocked: boolean;
}

/**
 * Authoritatively resolves the next `payment_resolution_status` for any
 * payment_sessions mutation, enforcing terminal finality and non-regression.
 */
export function resolveAuthoritativePaymentResolutionStatus(
  input: PaymentResolutionTransitionInput,
): PaymentResolutionTransitionResult {
  const existingRes = normUpper(input.existingResolutionStatus);
  const existingStatus = normLower(input.existingStatus);
  const existingConf = normUpper(input.existingCaptureConfirmationState);
  const nextStatus = normLower(input.nextStatus) || existingStatus;
  const nextProviderState = normUpper(input.nextProviderState);
  const nextConf = normUpper(input.nextCaptureConfirmationState) || existingConf;
  const proposedRes = normUpper(input.proposedResolutionStatus);

  const alreadyFinanciallyComplete =
    existingRes === "FINANCIAL_COMPLETION"
    || (existingStatus === "captured" && existingConf === "FULLY_CAPTURED")
    || existingStatus === "refunded"
    || existingStatus === "reversed";

  // 1. Monotonic guard: once financially complete, stale pre-capture pending
  //    proposals from duplicate/delayed webhooks or retries MUST NOT regress.
  //    Legitimate subsequent refunds, reversals, disputes, or newly confirmed
  //    post-capture recovery obligations (explicit recoveryRequired + shortfall)
  //    are NEVER suppressed.
  if (alreadyFinanciallyComplete) {
    if (
      POST_SETTLEMENT_TRANSITIONS.has(proposedRes)
      || nextStatus === "refunded"
      || nextStatus === "reversed"
      || nextProviderState === "REFUNDED"
    ) {
      return {
        payment_resolution_status:
          POST_SETTLEMENT_TRANSITIONS.has(proposedRes)
            ? proposedRes
            : "REFUNDED",
        recovery_required: false,
        regressed_blocked: false,
      };
    }
    if (
      proposedRes === "PAYMENT_RECOVERY_REQUIRED"
      && input.recoveryRequired === true
      && nextConf === "PARTIALLY_CAPTURED"
    ) {
      return {
        payment_resolution_status: "PAYMENT_RECOVERY_REQUIRED",
        recovery_required: true,
        regressed_blocked: false,
      };
    }
    if (
      !proposedRes
      || PENDING_RESOLUTION_STATUSES.has(proposedRes)
      || proposedRes === "PAYMENT_RECOVERY_REQUIRED"
    ) {
      return {
        payment_resolution_status: "FINANCIAL_COMPLETION",
        recovery_required: false,
        regressed_blocked: Boolean(proposedRes && proposedRes !== "FINANCIAL_COMPLETION"),
      };
    }
  }

  // 2. Provider-confirmed full capture (including after same-order incremental auth)
  //    ALWAYS advances to FINANCIAL_COMPLETION and clears recovery_required.
  if (
    nextConf === "FULLY_CAPTURED"
    || (
      nextStatus === "captured"
      && (nextProviderState === "COMPLETED" || nextProviderState === "CAPTURED")
      && input.capturedConfirmedPence != null
      && input.payablePence != null
      && input.payablePence > 0
      && input.capturedConfirmedPence >= input.payablePence
    )
  ) {
    return {
      payment_resolution_status: "FINANCIAL_COMPLETION",
      recovery_required: false,
      regressed_blocked: Boolean(
        proposedRes && PENDING_RESOLUTION_STATUSES.has(proposedRes),
      ),
    };
  }

  // 3. Refund / reversal is a terminal financial state — never regresses to pending.
  if (
    nextStatus === "refunded"
    || nextStatus === "reversed"
    || nextProviderState === "REFUNDED"
  ) {
    return {
      payment_resolution_status: "FINANCIAL_COMPLETION",
      recovery_required: false,
      regressed_blocked: Boolean(
        proposedRes && PENDING_RESOLUTION_STATUSES.has(proposedRes),
      ),
    };
  }

  // 4. Full hold release (zero charge) is terminal financial completion.
  if (nextStatus === "released") {
    return {
      payment_resolution_status: "FINANCIAL_COMPLETION",
      recovery_required: false,
      regressed_blocked: Boolean(
        proposedRes && PENDING_RESOLUTION_STATUSES.has(proposedRes),
      ),
    };
  }

  // 5. Partial capture (e.g. genuine provider decline on incremental auth → safe partial capture)
  if (nextConf === "PARTIALLY_CAPTURED") {
    if (input.remainderReleased === true) {
      return {
        payment_resolution_status: "REMAINDER_RELEASED",
        recovery_required: input.recoveryRequired === true,
        regressed_blocked: Boolean(
          proposedRes && PENDING_RESOLUTION_STATUSES.has(proposedRes),
        ),
      };
    }
    if (input.recoveryRequired === true || proposedRes === "PAYMENT_RECOVERY_REQUIRED") {
      return {
        payment_resolution_status: "PAYMENT_RECOVERY_REQUIRED",
        recovery_required: true,
        regressed_blocked: false,
      };
    }
    return {
      payment_resolution_status: "PARTIALLY_CAPTURED",
      regressed_blocked: Boolean(
        proposedRes && PENDING_RESOLUTION_STATUSES.has(proposedRes),
      ),
    };
  }

  // 6. Residual remainder confirmed released on an already-captured session.
  if (input.remainderReleased === true && nextStatus === "captured") {
    return {
      payment_resolution_status:
        existingRes === "FINANCIAL_COMPLETION"
          ? "FINANCIAL_COMPLETION"
          : "REMAINDER_RELEASED",
      regressed_blocked: Boolean(
        proposedRes && PENDING_RESOLUTION_STATUSES.has(proposedRes),
      ),
    };
  }

  // 7. Terminal non-regression for REMAINDER_RELEASED against stale pending proposals.
  if (
    TERMINAL_RESOLUTION_STATUSES.has(existingRes)
    && proposedRes
    && PENDING_RESOLUTION_STATUSES.has(proposedRes)
  ) {
    return {
      payment_resolution_status: existingRes,
      regressed_blocked: true,
    };
  }

  return {
    payment_resolution_status: proposedRes || existingRes || null,
    regressed_blocked: false,
  };
}

/**
 * Applies monotonic payment_resolution_status rules to an outgoing payment_sessions patch.
 */
export function applyPaymentResolutionStatusToPatch(
  patch: Record<string, unknown>,
  existing?: {
    payment_resolution_status?: string | null;
    status?: string | null;
    capture_confirmation_state?: string | null;
  } | null,
  extra?: {
    capturedConfirmedPence?: number | null;
    payablePence?: number | null;
    remainderReleased?: boolean;
  },
): Record<string, unknown> {
  const out = { ...patch };
  const resolved = resolveAuthoritativePaymentResolutionStatus({
    existingResolutionStatus: existing?.payment_resolution_status ?? null,
    existingStatus: existing?.status ?? null,
    existingCaptureConfirmationState: existing?.capture_confirmation_state ?? null,
    nextStatus: typeof out.status === "string" ? out.status : null,
    nextProviderState: typeof out.provider_state === "string" ? out.provider_state : null,
    nextCaptureConfirmationState:
      typeof out.capture_confirmation_state === "string"
        ? out.capture_confirmation_state
        : null,
    proposedResolutionStatus:
      typeof out.payment_resolution_status === "string"
        ? out.payment_resolution_status
        : null,
    capturedConfirmedPence:
      extra?.capturedConfirmedPence
        ?? (typeof out.capture_confirmed_pence === "number" ? out.capture_confirmed_pence : null),
    payablePence: extra?.payablePence ?? null,
    remainderReleased: extra?.remainderReleased === true,
    recoveryRequired:
      typeof out.recovery_required === "boolean" ? out.recovery_required : null,
  });

  if (resolved.payment_resolution_status) {
    out.payment_resolution_status = resolved.payment_resolution_status;
  }
  if (typeof resolved.recovery_required === "boolean") {
    out.recovery_required = resolved.recovery_required;
  }
  return out;
}
