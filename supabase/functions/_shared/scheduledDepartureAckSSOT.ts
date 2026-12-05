/**
 * Phase 5 — Urgent Scheduled Departure Acknowledgement SSOT.
 *
 * Default authoritative window = countdownSeconds (45). Heading to Pickup at/after
 * the current deadline MUST be rejected.
 *
 * Presentation-relative extension (MK-261205-003, approved):
 * On first valid presentation ACK (ack_offer_delivery after present — never push
 * send alone), if remaining < 30s, extend once to presented_at+30s, capped at
 * armed_at+75s. Instant offers keep their own wave policy (e.g. 6 minutes).
 *
 * scheduled_departure_ack_grace_seconds remains DEPRECATED and must not extend
 * the driver window. Timeout rescue uses the (possibly extended) deadline.
 *
 * Heading to Pickup = departure acknowledgement (not a second booking Accept).
 * Cancel / acknowledgement_timeout → exclusive rescue → existing instant dispatch.
 */

export const PHASE5_DEPARTURE_ACK_COUNTDOWN_SECONDS = 45 as const;

/** Minimum genuine response opportunity after first presentation ACK. */
export const PHASE5_PRESENTATION_MIN_RESPONSE_MS = 30_000 as const;
/** Absolute customer hold from arm time (45s base + 30s max stretch). */
export const PHASE5_PRESENTATION_HARD_CUSTOMER_BOUND_MS = 75_000 as const;

export type DepartureAckConfig = {
  /** Must stay false until compatible Driver OTA adoption is verified. */
  enabled: boolean;
  countdownSeconds: number;
  /**
   * Ignored for ack/timeout math (always treated as 0 for driver window).
   * @deprecated
   */
  graceSeconds: number;
};

export function resolveDepartureAckConfig(
  row: Record<string, unknown> | null | undefined,
): DepartureAckConfig {
  // Fail closed: missing / unset → disabled until rollout enables after OTA adoption.
  const enabledRaw = row?.scheduled_departure_ack_enabled;
  let enabled = false;
  if (typeof enabledRaw === "boolean") enabled = enabledRaw;
  else if (enabledRaw != null && enabledRaw !== "") {
    const v = String(enabledRaw).trim().toLowerCase();
    if (v === "true" || v === "1" || v === "yes") enabled = true;
  }

  const countdown = parseInt(String(row?.scheduled_departure_ack_seconds ?? ""), 10);
  return {
    enabled,
    countdownSeconds: Number.isFinite(countdown) && countdown > 0
      ? countdown
      : PHASE5_DEPARTURE_ACK_COUNTDOWN_SECONDS,
    // Never extend the driver window via grace.
    graceSeconds: 0,
  };
}

export function computeDepartureAckDeadlineMs(input: {
  nowMs: number;
  countdownSeconds?: number;
}): number {
  const seconds = Math.max(
    1,
    Math.floor(input.countdownSeconds ?? PHASE5_DEPARTURE_ACK_COUNTDOWN_SECONDS),
  );
  return input.nowMs + seconds * 1000;
}

/**
 * Timeout rescue may run when server now >= authoritative deadline.
 * No grace extension — poll lag is infrastructure recovery, not driver time.
 */
export function isDepartureAckTimedOut(input: {
  nowMs: number;
  deadlineMs: number | null | undefined;
  /** Ignored — kept for call-site compat. */
  graceSeconds?: number;
}): boolean {
  void input.graceSeconds;
  if (input.deadlineMs == null || !Number.isFinite(input.deadlineMs)) return false;
  return input.nowMs >= input.deadlineMs;
}

/**
 * Heading to Pickup allowed only while now < deadline (strict).
 * Requests at or after deadline are rejected even if expiry worker has not run.
 */
export function canAcknowledgeDeparture(input: {
  nowMs: number;
  deadlineMs: number | null | undefined;
  ackStatus: string | null | undefined;
  /** Ignored — kept for call-site compat. Never extends the window. */
  graceSeconds?: number;
}): boolean {
  void input.graceSeconds;
  const status = String(input.ackStatus ?? "").trim().toLowerCase();
  if (status && status !== "pending") return false;
  if (input.deadlineMs == null || !Number.isFinite(input.deadlineMs)) {
    // Legacy Phase 4 armed rows without ack columns — allow until offer expiry rescue.
    return status === "" || status === "pending";
  }
  return input.nowMs < input.deadlineMs;
}

export function buildDepartureAckArmPatch(input: {
  nowIso: string;
  deadlineIso: string;
  driverId: string;
  nonce: string;
}): {
  scheduled_status: "awaiting_activation_accept";
  scheduled_ack_status: "pending";
  scheduled_ack_deadline_at: string;
  scheduled_ack_armed_at: string;
  scheduled_ack_driver_id: string;
  scheduled_ack_nonce: string;
  scheduled_ack_acknowledged_at: null;
  scheduled_ack_resolved_at: null;
  scheduled_ack_resolution_reason: null;
  updated_at: string;
} {
  return {
    scheduled_status: "awaiting_activation_accept",
    scheduled_ack_status: "pending",
    scheduled_ack_deadline_at: input.deadlineIso,
    scheduled_ack_armed_at: input.nowIso,
    scheduled_ack_driver_id: input.driverId,
    scheduled_ack_nonce: input.nonce,
    scheduled_ack_acknowledged_at: null,
    scheduled_ack_resolved_at: null,
    scheduled_ack_resolution_reason: null,
    updated_at: input.nowIso,
  };
}

export function buildDepartureAckAcknowledgedFields(input: {
  nowIso: string;
}): {
  scheduled_ack_status: "acknowledged";
  scheduled_ack_acknowledged_at: string;
  scheduled_ack_resolved_at: string;
  scheduled_ack_resolution_reason: "heading_to_pickup";
} {
  return {
    scheduled_ack_status: "acknowledged",
    scheduled_ack_acknowledged_at: input.nowIso,
    scheduled_ack_resolved_at: input.nowIso,
    scheduled_ack_resolution_reason: "heading_to_pickup",
  };
}

/**
 * Compute a one-shot presentation-relative deadline extension for exclusive
 * scheduled JIT activation. Never applies to instant / rematch / stacked waves.
 *
 * Idempotent: alreadyExtended → no. Never revives expired / converted bookings.
 */
export function computeExclusivePresentationWindowExtension(input: {
  nowMs: number;
  armedAtMs: number | null | undefined;
  currentExpiresAtMs: number | null | undefined;
  alreadyExtended: boolean;
  offerStatus?: string | null;
  scheduledStatus?: string | null;
  scheduledAckStatus?: string | null;
  /** Snapshot / kind marker — exclusive departure-ack only. */
  departureAcknowledgement?: boolean | null;
  minResponseMs?: number;
  hardCustomerBoundMs?: number;
}): {
  extend: boolean;
  newExpiresAtMs: number | null;
  reason: string;
} {
  const minMs = input.minResponseMs ?? PHASE5_PRESENTATION_MIN_RESPONSE_MS;
  const hardMs =
    input.hardCustomerBoundMs ?? PHASE5_PRESENTATION_HARD_CUSTOMER_BOUND_MS;

  if (input.alreadyExtended) {
    return { extend: false, newExpiresAtMs: null, reason: "already_extended" };
  }
  if (input.departureAcknowledgement !== true) {
    return { extend: false, newExpiresAtMs: null, reason: "not_departure_ack" };
  }
  const offerStatus = String(input.offerStatus ?? "").trim().toLowerCase();
  if (offerStatus && offerStatus !== "pending") {
    return { extend: false, newExpiresAtMs: null, reason: "offer_not_pending" };
  }
  const sched = String(input.scheduledStatus ?? "").trim().toLowerCase();
  if (sched !== "awaiting_activation_accept") {
    return {
      extend: false,
      newExpiresAtMs: null,
      reason: "not_awaiting_activation",
    };
  }
  const ack = String(input.scheduledAckStatus ?? "").trim().toLowerCase();
  if (ack && ack !== "pending") {
    return { extend: false, newExpiresAtMs: null, reason: "ack_not_pending" };
  }
  const expiresAt = input.currentExpiresAtMs;
  if (expiresAt == null || !Number.isFinite(expiresAt)) {
    return { extend: false, newExpiresAtMs: null, reason: "missing_expires" };
  }
  // Never revive an already-expired offer.
  if (expiresAt <= input.nowMs) {
    return { extend: false, newExpiresAtMs: null, reason: "already_expired" };
  }
  const remaining = expiresAt - input.nowMs;
  if (remaining >= minMs) {
    return {
      extend: false,
      newExpiresAtMs: null,
      reason: "sufficient_remaining",
    };
  }
  const armedAt = input.armedAtMs;
  if (armedAt == null || !Number.isFinite(armedAt)) {
    return { extend: false, newExpiresAtMs: null, reason: "missing_armed_at" };
  }
  const candidate = Math.min(input.nowMs + minMs, armedAt + hardMs);
  if (!(candidate > expiresAt)) {
    return { extend: false, newExpiresAtMs: null, reason: "cap_not_greater" };
  }
  return {
    extend: true,
    newExpiresAtMs: candidate,
    reason: "presentation_min_response",
  };
}

/** Soft presence failures that must NOT block Phase 5 arm (offline reconnect window). */
export const DEPARTURE_ACK_SOFT_INELIGIBILITY = new Set([
  "driver_offline",
  "online_intent_false",
  "presence_not_online",
  "stale_heartbeat",
  "missing_presence",
  "stale_location",
  "unreachable",
  "missing_location",
  "no_delivery_channel",
]);

export function isSoftPresenceIneligibilityForDepartureAck(reason: string): boolean {
  return DEPARTURE_ACK_SOFT_INELIGIBILITY.has(String(reason ?? "").trim().toLowerCase());
}
