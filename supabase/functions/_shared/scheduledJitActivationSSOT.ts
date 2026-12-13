/**
 * Phase 4 — Just-in-Time departure deadline SSOT (confirmed-driver path only).
 *
 * deadline = scheduled_at − target_early_arrival − driver_to_pickup_eta − safety_buffer
 *
 * Feature-gated execution mode:
 * - departure_ack: Phase 5 — arm 45s Heading to Pickup / Cancel (DEFAULT when enabled)
 * - ack_nro: Phase 4 fallback — exclusive NRO with lockedDriverResponseMinutes
 * - auto_en_route: FORBIDDEN — resolveJitExecutionMode never returns this
 *
 * Unclaimed Local/Long conversion timings stay on scheduledActivationSSOT.
 */

export type ScheduledJitDistanceKind = "local" | "long";

/** Phase 5 default is departure_ack; ack_nro remains Phase 4 fallback. */
export type ScheduledJitExecutionMode = "departure_ack" | "ack_nro" | "auto_en_route";

export type ScheduledJitActivationConfig = {
  targetEarlyArrivalMinutes: number;
  localSafetyBufferMinutes: number;
  longSafetyBufferMinutes: number;
  longDistanceEtaThresholdMinutes: number;
  oscillationToleranceMinutes: number;
  /**
   * Base planning horizon (minutes before pickup). Effective horizon also expands
   * with last-known ETA / long-distance lead so distant drivers are not concealed.
   */
  planningHorizonMinutes: number;
  /**
   * Consecutive elevated-ETA samples required before sticky deadline pulls earlier
   * past the previous ETA (spike damping — not a fixed-activation clamp).
   */
  etaSpikeConfirmSamples: number;
  /**
   * Max relative ETA jump accepted in one sample without confirmation (e.g. 1.35 = +35%).
   */
  etaSpikeMaxRelativeJump: number;
  /**
   * Kept for migration compatibility; IGNORED for deadline math.
   * Fixed Local/Long is fallback-only when ETA unavailable — never delays a genuine JIT deadline.
   * @deprecated
   */
  maxEarlyPullAheadOfFixedMinutes: number;
  /**
   * Always forced false — no-ack en_route cannot be enabled.
   * Phase 5 stamps en_route only after Heading to Pickup acknowledgement.
   */
  autoActivateEnabled: boolean;
  /** Phase 5 departure acknowledgement (45s). When false, arm Phase 4 exclusive NRO. */
  departureAckEnabled: boolean;
  departureAckSeconds: number;
  departureAckGraceSeconds: number;
  /**
   * Capability token Driver must advertise on active-device bind.
   * Global flag alone is insufficient — see scheduledDepartureAckCapabilitySSOT.
   */
  departureAckCapabilityKey: string;
  /** Optional semver floor; null = capability key alone. */
  departureAckMinAppVersion: string | null;
  /**
   * Adaptive bidirectional sticky postpone (MK-261213-002).
   * Default false — earlier-only sticky until explicitly enabled in
   * global_dispatch_settings.jit_adaptive_postpone_enabled.
   */
  adaptivePostponeEnabled: boolean;
};

export const SCHEDULED_JIT_ACTIVATION_DEFAULTS: ScheduledJitActivationConfig = {
  targetEarlyArrivalMinutes: 5,
  localSafetyBufferMinutes: 3,
  longSafetyBufferMinutes: 5,
  longDistanceEtaThresholdMinutes: 30,
  oscillationToleranceMinutes: 2,
  planningHorizonMinutes: 180,
  etaSpikeConfirmSamples: 2,
  etaSpikeMaxRelativeJump: 1.35,
  maxEarlyPullAheadOfFixedMinutes: 20, // unused for clamp — retained for column compat
  autoActivateEnabled: false,
  // Fail closed until capability-aware OTA rollout enables the flag.
  departureAckEnabled: false,
  departureAckSeconds: 45,
  /** @deprecated Ignored for deadline math — driver window is exactly 45s. */
  departureAckGraceSeconds: 0,
  departureAckCapabilityKey: "scheduled_departure_ack_v2",
  departureAckMinAppVersion: null,
  adaptivePostponeEnabled: false,
};

export type ScheduledJitDbRow = {
  jit_target_early_arrival_minutes?: number | null;
  jit_local_safety_buffer_minutes?: number | null;
  jit_long_safety_buffer_minutes?: number | null;
  jit_long_distance_eta_threshold_minutes?: number | null;
  jit_oscillation_tolerance_minutes?: number | null;
  jit_planning_horizon_minutes?: number | null;
  jit_max_early_pull_ahead_of_fixed_minutes?: number | null;
  jit_eta_spike_confirm_samples?: number | null;
  jit_auto_activate_enabled?: boolean | null;
  jit_adaptive_postpone_enabled?: boolean | null;
  scheduled_departure_ack_enabled?: boolean | null;
  scheduled_departure_ack_seconds?: number | null;
  scheduled_departure_ack_grace_seconds?: number | null;
  scheduled_departure_ack_capability_key?: string | null;
  scheduled_departure_ack_min_app_version?: string | null;
};

function parsePositiveInt(raw: unknown, fallback: number): number {
  if (raw == null || raw === "") return fallback;
  const n = parseInt(String(raw), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseBool(raw: unknown, fallback: boolean): boolean {
  if (raw == null || raw === "") return fallback;
  if (typeof raw === "boolean") return raw;
  const v = String(raw).trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes") return true;
  if (v === "false" || v === "0" || v === "no") return false;
  return fallback;
}

export function resolveScheduledJitActivationConfig(
  row: ScheduledJitDbRow | null | undefined,
): ScheduledJitActivationConfig {
  if (!row) return { ...SCHEDULED_JIT_ACTIVATION_DEFAULTS };
  return {
    targetEarlyArrivalMinutes: parsePositiveInt(
      row.jit_target_early_arrival_minutes,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.targetEarlyArrivalMinutes,
    ),
    localSafetyBufferMinutes: parsePositiveInt(
      row.jit_local_safety_buffer_minutes,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.localSafetyBufferMinutes,
    ),
    longSafetyBufferMinutes: parsePositiveInt(
      row.jit_long_safety_buffer_minutes,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.longSafetyBufferMinutes,
    ),
    longDistanceEtaThresholdMinutes: parsePositiveInt(
      row.jit_long_distance_eta_threshold_minutes,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.longDistanceEtaThresholdMinutes,
    ),
    oscillationToleranceMinutes: parsePositiveInt(
      row.jit_oscillation_tolerance_minutes,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.oscillationToleranceMinutes,
    ),
    planningHorizonMinutes: parsePositiveInt(
      row.jit_planning_horizon_minutes,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.planningHorizonMinutes,
    ),
    etaSpikeConfirmSamples: parsePositiveInt(
      row.jit_eta_spike_confirm_samples,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.etaSpikeConfirmSamples,
    ),
    etaSpikeMaxRelativeJump:
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.etaSpikeMaxRelativeJump,
    maxEarlyPullAheadOfFixedMinutes: parsePositiveInt(
      row.jit_max_early_pull_ahead_of_fixed_minutes,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.maxEarlyPullAheadOfFixedMinutes,
    ),
    // DB flag ignored — always false (no-ack path cannot be enabled).
    autoActivateEnabled: false,
    departureAckEnabled: parseBool(
      row.scheduled_departure_ack_enabled,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.departureAckEnabled,
    ),
    departureAckSeconds: parsePositiveInt(
      row.scheduled_departure_ack_seconds,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.departureAckSeconds,
    ),
    departureAckGraceSeconds: parsePositiveInt(
      row.scheduled_departure_ack_grace_seconds,
      SCHEDULED_JIT_ACTIVATION_DEFAULTS.departureAckGraceSeconds,
    ),
    departureAckCapabilityKey: (() => {
      const key = String(
        row.scheduled_departure_ack_capability_key ??
          SCHEDULED_JIT_ACTIVATION_DEFAULTS.departureAckCapabilityKey,
      ).trim();
      return key || SCHEDULED_JIT_ACTIVATION_DEFAULTS.departureAckCapabilityKey;
    })(),
    departureAckMinAppVersion: (() => {
      const raw = row.scheduled_departure_ack_min_app_version;
      if (raw == null || String(raw).trim() === "") return null;
      return String(raw).trim();
    })(),
    // Fail closed: missing/null column → earlier-only sticky.
    adaptivePostponeEnabled: parseBool(row.jit_adaptive_postpone_enabled, false),
  };
}

export function classifyJitDistanceKind(input: {
  driverToPickupEtaMinutes: number;
  longDistanceEtaThresholdMinutes: number;
}): { kind: ScheduledJitDistanceKind; etaMinutes: number } {
  const threshold = Math.max(1, Math.floor(input.longDistanceEtaThresholdMinutes));
  const eta = Math.max(0, Math.ceil(Number(input.driverToPickupEtaMinutes) || 0));
  const kind: ScheduledJitDistanceKind = eta >= threshold ? "long" : "local";
  return { kind, etaMinutes: eta };
}

export function safetyBufferMinutesForJitKind(
  kind: ScheduledJitDistanceKind,
  config: Pick<
    ScheduledJitActivationConfig,
    "localSafetyBufferMinutes" | "longSafetyBufferMinutes"
  >,
): number {
  return kind === "long"
    ? Math.max(1, Math.floor(config.longSafetyBufferMinutes))
    : Math.max(1, Math.floor(config.localSafetyBufferMinutes));
}

export function computeJitDepartureDeadlineMs(input: {
  scheduledAtMs: number;
  driverToPickupEtaMinutes: number;
  config: ScheduledJitActivationConfig;
}): {
  kind: ScheduledJitDistanceKind;
  deadlineMs: number;
  etaMinutes: number;
  earlyArrivalMinutes: number;
  safetyBufferMinutes: number;
} {
  const classified = classifyJitDistanceKind({
    driverToPickupEtaMinutes: input.driverToPickupEtaMinutes,
    longDistanceEtaThresholdMinutes: input.config.longDistanceEtaThresholdMinutes,
  });
  const early = Math.max(0, Math.floor(input.config.targetEarlyArrivalMinutes));
  const buffer = safetyBufferMinutesForJitKind(classified.kind, input.config);
  const deadlineMs =
    input.scheduledAtMs -
    (early + classified.etaMinutes + buffer) * 60_000;
  return {
    kind: classified.kind,
    deadlineMs,
    etaMinutes: classified.etaMinutes,
    earlyArrivalMinutes: early,
    safetyBufferMinutes: buffer,
  };
}

/**
 * Effective horizon must cover distant drivers (ETA-based lead), not only 90/180m.
 * Example: ETA 45 + early 5 + buffer 5 + margin 30 → ≥85; default floor 180.
 */
export function effectiveJitPlanningHorizonMinutes(input: {
  config: ScheduledJitActivationConfig;
  lastKnownEtaMinutes?: number | null;
  fixedLongActivationMinutes?: number | null;
}): number {
  const early = Math.max(0, Math.floor(input.config.targetEarlyArrivalMinutes));
  const buffer = Math.max(
    input.config.localSafetyBufferMinutes,
    input.config.longSafetyBufferMinutes,
  );
  const fromEta =
    input.lastKnownEtaMinutes != null && Number.isFinite(input.lastKnownEtaMinutes)
      ? Math.ceil(Number(input.lastKnownEtaMinutes)) + early + buffer + 30
      : 0;
  const fromLongThreshold =
    input.config.longDistanceEtaThresholdMinutes + early + buffer + 45;
  const fromFixedLong =
    input.fixedLongActivationMinutes != null &&
      Number.isFinite(input.fixedLongActivationMinutes)
      ? Math.ceil(Number(input.fixedLongActivationMinutes)) + 30
      : 0;
  return Math.max(
    Math.floor(input.config.planningHorizonMinutes),
    fromEta,
    fromLongThreshold,
    fromFixedLong,
  );
}

/** True when ETA monitoring / sticky updates are allowed. */
export function isWithinJitPlanningHorizon(input: {
  nowMs: number;
  scheduledAtMs: number;
  planningHorizonMinutes: number;
}): boolean {
  if (!Number.isFinite(input.scheduledAtMs)) return false;
  const openAt =
    input.scheduledAtMs -
    Math.max(1, Math.floor(input.planningHorizonMinutes)) * 60_000;
  return input.nowMs >= openAt;
}

/**
 * Validate a proposed road/cache ETA against prior samples.
 *
 * Bug #29 (MK-261115-002): never replace a valid road ETA with haversine merely
 * because proposed < 70% of haversine. Conservative haversine (20 km/h × 1.45)
 * routinely exceeds motorway / dual-carriageway / rural road ETAs (15 vs 53).
 * Haversine is fallback-only when routing is unavailable — not an override floor.
 *
 * Spikes (large jumps vs previous) still require consecutive confirmation before
 * sticky pull-earlier.
 */
export function validateJitEtaMinutes(input: {
  proposedEtaMinutes: number;
  previousEtaMinutes: number | null | undefined;
  /** Informational only — never overrides a valid proposed road ETA. */
  haversineEtaMinutes: number | null | undefined;
  consecutiveElevatedSamples: number;
  config: Pick<
    ScheduledJitActivationConfig,
    "etaSpikeConfirmSamples" | "etaSpikeMaxRelativeJump"
  >;
  /** Reject absurd durations (minutes). Default 24h. */
  maxPlausibleEtaMinutes?: number;
}): {
  acceptedEtaMinutes: number;
  consecutiveElevatedSamples: number;
  rejectedSpike: boolean;
  /** True when proposed was discarded as non-finite / non-positive / absurd. */
  rejectedInvalid: boolean;
  /** Haversine compared but never applied as an override (Bug #29 lock). */
  haversineOverrideApplied: false;
} {
  const raw = Number(input.proposedEtaMinutes);
  const maxPlausible = Math.max(
    60,
    Math.floor(input.maxPlausibleEtaMinutes ?? 24 * 60),
  );
  if (!Number.isFinite(raw) || raw <= 0 || raw > maxPlausible) {
    const prev =
      input.previousEtaMinutes != null && Number.isFinite(input.previousEtaMinutes)
        ? Math.max(1, Math.ceil(Number(input.previousEtaMinutes)))
        : null;
    return {
      acceptedEtaMinutes: prev ?? 1,
      consecutiveElevatedSamples: 0,
      rejectedSpike: false,
      rejectedInvalid: true,
      haversineOverrideApplied: false,
    };
  }

  const candidate = Math.max(1, Math.ceil(raw));
  const prev =
    input.previousEtaMinutes != null && Number.isFinite(input.previousEtaMinutes)
      ? Math.max(1, Math.ceil(Number(input.previousEtaMinutes)))
      : null;
  // haversineEtaMinutes retained for callers / diagnostics — deliberately unused
  // as an override (MK-261115-002).
  void input.haversineEtaMinutes;

  if (prev == null) {
    return {
      acceptedEtaMinutes: candidate,
      consecutiveElevatedSamples: 0,
      rejectedSpike: false,
      rejectedInvalid: false,
      haversineOverrideApplied: false,
    };
  }

  const jump = candidate / prev;
  const needsConfirm = jump > input.config.etaSpikeMaxRelativeJump;
  if (!needsConfirm) {
    return {
      acceptedEtaMinutes: candidate,
      consecutiveElevatedSamples: 0,
      rejectedSpike: false,
      rejectedInvalid: false,
      haversineOverrideApplied: false,
    };
  }

  const elevated = input.consecutiveElevatedSamples + 1;
  if (elevated >= Math.max(1, input.config.etaSpikeConfirmSamples)) {
    return {
      acceptedEtaMinutes: candidate,
      consecutiveElevatedSamples: 0,
      rejectedSpike: false,
      rejectedInvalid: false,
      haversineOverrideApplied: false,
    };
  }
  // Hold previous ETA until spike confirms — avoids hours-early false arm from noise.
  return {
    acceptedEtaMinutes: prev,
    consecutiveElevatedSamples: elevated,
    rejectedSpike: true,
    rejectedInvalid: false,
    haversineOverrideApplied: false,
  };
}

/** Build investigation-grade JIT ETA source attribution (persisted string). */
export function buildJitEtaSourceAttribution(input: {
  tierReason: string;
  roadEtaMinutes: number | null;
  selectedEtaMinutes: number | null;
  haversineEtaMinutes: number | null;
  roadSource: "route_cache" | "haversine_fallback" | "none" | string;
  gpsFresh: boolean;
  gpsAgeSeconds: number | null;
  routeAgeSeconds: number | null;
  originDriftMeters: number | null;
  fallbackReason: string | null;
}): string {
  const parts = [
    input.tierReason,
    `road_src=${input.roadSource}`,
    `road=${input.roadEtaMinutes ?? "null"}`,
    `selected=${input.selectedEtaMinutes ?? "null"}`,
    `hav=${input.haversineEtaMinutes ?? "null"}`,
    `gps=${input.gpsFresh ? "fresh" : "stale"}`,
    `gps_age_s=${input.gpsAgeSeconds ?? "null"}`,
    `route_age_s=${input.routeAgeSeconds ?? "null"}`,
    `origin_drift_m=${
      input.originDriftMeters != null
        ? Math.round(input.originDriftMeters)
        : "null"
    }`,
  ];
  if (input.fallbackReason) parts.push(`fallback=${input.fallbackReason}`);
  return parts.join("|");
}

/**
 * Reuse a previously stamped dynamic deadline when the current tick cannot
 * resolve ETA (stale presence / outside horizon). Fixed T−11 must not win
 * merely because this minute's ETA failed.
 *
 * Invalid when: missing stamp, basis ≠ scheduled_at (reschedule), or the
 * evaluating confirmed driver does not match the trip's current assignment.
 * Callers must clear JIT monitor columns on release/reassignment.
 */
export function resolveReusableStickyJitDeadlineMs(input: {
  activateAtIso: string | null | undefined;
  basisScheduledAtIso: string | null | undefined;
  currentScheduledAtIso: string | null | undefined;
  evaluatingConfirmedDriverId: string | null | undefined;
  tripConfirmedDriverId: string | null | undefined;
}): { deadlineMs: number | null; reason: string } {
  const driver = String(input.evaluatingConfirmedDriverId ?? "").trim();
  const tripDriver = String(input.tripConfirmedDriverId ?? "").trim();
  if (!driver || !tripDriver || driver !== tripDriver) {
    return { deadlineMs: null, reason: "driver_mismatch_or_unassigned" };
  }

  const activateMs = input.activateAtIso ? Date.parse(String(input.activateAtIso)) : NaN;
  if (!Number.isFinite(activateMs)) {
    return { deadlineMs: null, reason: "no_stamped_deadline" };
  }

  const basisMs = input.basisScheduledAtIso
    ? Date.parse(String(input.basisScheduledAtIso))
    : NaN;
  const scheduledMs = input.currentScheduledAtIso
    ? Date.parse(String(input.currentScheduledAtIso))
    : NaN;
  if (!Number.isFinite(basisMs) || !Number.isFinite(scheduledMs)) {
    return { deadlineMs: null, reason: "basis_or_scheduled_unreadable" };
  }
  if (Math.abs(basisMs - scheduledMs) >= 1_000) {
    return { deadlineMs: null, reason: "basis_rescheduled" };
  }

  return { deadlineMs: activateMs, reason: "sticky_reused" };
}

/** Consecutive reliable route_fresh passes required before postponing sticky. */
export const SCHEDULED_JIT_POSTPONE_CONFIRM_SAMPLES = 2;

/**
 * Minimum wall time between first pending stamp and second confirm.
 * Prevents overlapping cron workers (even when the second reads after the
 * first CAS-updates samples) from counting as two independent monitoring passes.
 * Must span distinct scheduled-dispatch ticks (~1 min cron).
 */
export const SCHEDULED_JIT_POSTPONE_MIN_CONFIRM_GAP_MS = 45_000;

export type StickyJitReconcileReason =
  | "initial"
  | "pulled_earlier"
  | "unchanged"
  | "basis_reset"
  | "postpone_pending"
  | "postponed"
  | "postpone_blocked_armed"
  | "postpone_blocked_due"
  | "postpone_blocked_unreliable"
  | "postpone_reset"
  | "flag_off_rollback";

export type StickyPostponePendingState = {
  candidateDeadlineMs: number;
  confirmSamples: number;
  evidenceKey: string;
  /** Wall time when this pending sample was first accepted (gap gate). */
  observedAtMs: number;
};

/**
 * Stable identity for postpone confirmation (trip + driver + pickup + schedule basis).
 * Pickup coords rounded to ~11m so GPS noise does not reset confirmation.
 */
export function buildJitPostponeEvidenceKey(input: {
  tripId: string;
  confirmedDriverId: string;
  pickupLat: number;
  pickupLng: number;
  basisScheduledAtMs: number;
}): string {
  const lat = Math.round(Number(input.pickupLat) * 10_000) / 10_000;
  const lng = Math.round(Number(input.pickupLng) * 10_000) / 10_000;
  return [
    String(input.tripId ?? "").trim(),
    String(input.confirmedDriverId ?? "").trim(),
    `${lat},${lng}`,
    String(Math.trunc(input.basisScheduledAtMs)),
  ].join("|");
}

export function readStickyPostponePending(input: {
  candidateAtIso?: string | null;
  confirmSamples?: number | null;
  evidenceKey?: string | null;
  observedAtIso?: string | null;
}): StickyPostponePendingState | null {
  const key = String(input.evidenceKey ?? "").trim();
  const candidateMs = input.candidateAtIso
    ? Date.parse(String(input.candidateAtIso))
    : NaN;
  const samples = Math.floor(Number(input.confirmSamples) || 0);
  const observedAtMs = input.observedAtIso
    ? Date.parse(String(input.observedAtIso))
    : NaN;
  if (
    !key ||
    !Number.isFinite(candidateMs) ||
    samples < 1 ||
    !Number.isFinite(observedAtMs)
  ) {
    return null;
  }
  return {
    candidateDeadlineMs: candidateMs,
    confirmSamples: samples,
    evidenceKey: key,
    observedAtMs,
  };
}

/**
 * Stale-arm guard: after another worker postpones activate_at, a worker holding
 * an outdated due decision must not arm. Re-read deadline; arm only if still due.
 */
export function shouldArmAfterFreshDeadlineRead(input: {
  nowMs: number;
  freshActivateAtMs: number | null | undefined;
  freshScheduledStatus?: string | null;
  freshDriverId?: string | null;
}): { allowArm: boolean; reason: string } {
  const status = String(input.freshScheduledStatus ?? "").trim().toLowerCase();
  if (status === "awaiting_activation_accept") {
    return { allowArm: false, reason: "already_armed" };
  }
  if (input.freshDriverId != null && String(input.freshDriverId).trim() !== "") {
    return { allowArm: false, reason: "already_activated_driver" };
  }
  const deadline = input.freshActivateAtMs;
  if (deadline == null || !Number.isFinite(deadline)) {
    // No sticky stamp — allow arm only via fixed-fallback / overdue paths that
    // already decided due; caller still owns that decision.
    return { allowArm: true, reason: "no_sticky_deadline" };
  }
  if (input.nowMs < deadline) {
    return { allowArm: false, reason: "deadline_postponed_not_due" };
  }
  return { allowArm: true, reason: "deadline_still_due" };
}

/**
 * When adaptive postpone is disabled, restore any deadline that was moved later
 * while the flag was ON back to the pre-postpone sticky (safer earlier arm).
 * Pending confirmation is always cleared when the flag is OFF.
 */
export function resolveAdaptivePostponeFlagOffRollback(input: {
  adaptivePostponeEnabled: boolean;
  currentDeadlineMs: number | null | undefined;
  prePostponeDeadlineMs: number | null | undefined;
  hadPendingPostpone: boolean;
}): {
  shouldRestore: boolean;
  restoreDeadlineMs: number | null;
  clearPending: boolean;
  reason: "flag_on" | "flag_off_noop" | "flag_off_rollback" | "flag_off_clear_pending";
} {
  if (input.adaptivePostponeEnabled) {
    return {
      shouldRestore: false,
      restoreDeadlineMs: null,
      clearPending: false,
      reason: "flag_on",
    };
  }
  const pre = input.prePostponeDeadlineMs;
  const cur = input.currentDeadlineMs;
  // Only restore when current sticky is *later* than pre-postpone.
  // Never override a newer earlier pull (cur <= pre).
  if (
    pre != null &&
    Number.isFinite(pre) &&
    cur != null &&
    Number.isFinite(cur) &&
    cur > pre + 1_000
  ) {
    return {
      shouldRestore: true,
      restoreDeadlineMs: pre,
      clearPending: true,
      reason: "flag_off_rollback",
    };
  }
  if (input.hadPendingPostpone) {
    return {
      shouldRestore: false,
      restoreDeadlineMs: null,
      clearPending: true,
      reason: "flag_off_clear_pending",
    };
  }
  return {
    shouldRestore: false,
    restoreDeadlineMs: null,
    clearPending: false,
    reason: "flag_off_noop",
  };
}

/**
 * CAS expected confirm_samples for postpone writes.
 * Overlapping workers that both read samples=N cannot both advance — only the
 * first matching CAS wins; the loser must wait for a later monitoring pass.
 * Returns null when sample CAS is not required (deadline-only / clear paths).
 */
export function expectedPostponeConfirmSamplesForCas(input: {
  reason: StickyJitReconcileReason | "flag_off_rollback" | "flag_off_clear_pending";
  pendingBefore: StickyPostponePendingState | null;
}): number | null {
  const before = input.pendingBefore;
  if (input.reason === "postpone_pending") {
    return before?.confirmSamples ?? 0;
  }
  if (input.reason === "postponed") {
    return before?.confirmSamples ?? null;
  }
  return null;
}

/** Material adaptive audit events only — not every blocked monitoring tick. */
export function shouldEmitAdaptiveDeadlineAudit(
  reason: StickyJitReconcileReason | "flag_off_rollback" | "flag_off_clear_pending" | null,
): boolean {
  return (
    reason === "pulled_earlier" ||
    reason === "postponed" ||
    reason === "postpone_pending" ||
    reason === "postpone_reset" ||
    reason === "flag_off_rollback" ||
    reason === "initial" ||
    reason === "basis_reset"
  );
}

/**
 * Sticky deadline reconciliation — bidirectional with controlled postpone.
 *
 * Earlier: pull immediately when candidate ≤ prev − oscillation tolerance
 * (no extra confirmation delay).
 *
 * Later: postpone only when allowPostpone + reliable road evidence + lifecycle
 * pre-arm + identity match + ≥ tolerance later, confirmed across two consecutive
 * reliable passes. Conservative candidate = min(pass observations).
 *
 * Never postpone when the stored deadline is already due, or once armed /
 * activated. Callers that omit allowPostpone keep earlier-only behaviour.
 *
 * Formula unchanged: scheduled_at − early(5) − ETA − buffer(3 local / 5 long).
 */
export function reconcileStickyJitDeadline(input: {
  previousDeadlineMs: number | null | undefined;
  candidateDeadlineMs: number;
  oscillationToleranceMinutes: number;
  /** When scheduled_at changed, previous sticky is invalid. */
  basisScheduledAtMs?: number | null;
  currentScheduledAtMs: number;
  /** Opt-in adaptive postpone (default false = earlier-only). */
  allowPostpone?: boolean;
  /** Fresh GPS + authoritative road ETA (never haversine / degraded). */
  postponeEvidenceReliable?: boolean;
  /** Pre-confirmed only — false once armed or activated. */
  lifecycleAllowsPostpone?: boolean;
  /** Same trip / driver / pickup / schedule basis. */
  identityUnchanged?: boolean;
  evidenceKey?: string | null;
  pendingPostpone?: StickyPostponePendingState | null;
  postponeConfirmSamplesRequired?: number;
  /** When stored deadline is already due — never wait for a second sample. */
  previousDeadlineAlreadyDue?: boolean;
  /** Wall clock for min-gap between confirmation observations. */
  nowMs?: number;
  minConfirmGapMs?: number;
}): {
  deadlineMs: number;
  changed: boolean;
  reason: StickyJitReconcileReason;
  pendingPostpone: StickyPostponePendingState | null;
} {
  const candidate = input.candidateDeadlineMs;
  const nowMs = Number.isFinite(input.nowMs) ? Number(input.nowMs) : Date.now();
  const minGap = Math.max(
    0,
    Math.floor(
      input.minConfirmGapMs ?? SCHEDULED_JIT_POSTPONE_MIN_CONFIRM_GAP_MS,
    ),
  );
  const clearPending = {
    pendingPostpone: null as StickyPostponePendingState | null,
  };

  const basisOk =
    input.basisScheduledAtMs == null ||
    !Number.isFinite(input.basisScheduledAtMs) ||
    Math.abs(input.basisScheduledAtMs - input.currentScheduledAtMs) < 1_000;

  if (!basisOk) {
    return { deadlineMs: candidate, changed: true, reason: "basis_reset", ...clearPending };
  }

  const prev = input.previousDeadlineMs;
  if (prev == null || !Number.isFinite(prev)) {
    return { deadlineMs: candidate, changed: true, reason: "initial", ...clearPending };
  }

  const toleranceMs =
    Math.max(0, Math.floor(input.oscillationToleranceMinutes)) * 60_000;

  // Pull earlier immediately — never gate on postpone confirmation.
  if (candidate <= prev - toleranceMs) {
    return {
      deadlineMs: candidate,
      changed: true,
      reason: "pulled_earlier",
      ...clearPending,
    };
  }

  const laterEnough = candidate >= prev + toleranceMs;
  if (!laterEnough) {
    // Within oscillation band — keep sticky; drop stale postpone evidence.
    return {
      deadlineMs: prev,
      changed: false,
      reason: input.pendingPostpone ? "postpone_reset" : "unchanged",
      ...clearPending,
    };
  }

  // Candidate is meaningfully later than sticky — adaptive postpone gates.
  if (input.previousDeadlineAlreadyDue === true) {
    return {
      deadlineMs: prev,
      changed: false,
      reason: "postpone_blocked_due",
      ...clearPending,
    };
  }
  if (input.lifecycleAllowsPostpone === false) {
    return {
      deadlineMs: prev,
      changed: false,
      reason: "postpone_blocked_armed",
      ...clearPending,
    };
  }

  const allow = input.allowPostpone === true;
  const reliable = input.postponeEvidenceReliable === true;
  const identityOk = input.identityUnchanged !== false;
  const evidenceKey = String(input.evidenceKey ?? "").trim();

  if (!allow || !reliable || !identityOk || !evidenceKey) {
    return {
      deadlineMs: prev,
      changed: false,
      reason: "postpone_blocked_unreliable",
      ...clearPending,
    };
  }

  const required = Math.max(
    1,
    Math.floor(
      input.postponeConfirmSamplesRequired ??
        SCHEDULED_JIT_POSTPONE_CONFIRM_SAMPLES,
    ),
  );
  const pending = input.pendingPostpone;
  const pendingMatches =
    pending != null &&
    pending.evidenceKey === evidenceKey &&
    Number.isFinite(pending.candidateDeadlineMs) &&
    pending.confirmSamples >= 1;

  if (!pendingMatches) {
    return {
      deadlineMs: prev,
      changed: false,
      reason: "postpone_pending",
      pendingPostpone: {
        candidateDeadlineMs: candidate,
        confirmSamples: 1,
        evidenceKey,
        observedAtMs: nowMs,
      },
    };
  }

  // Conservative later deadline supported by both observations (earlier of the two).
  const conservative = Math.min(pending!.candidateDeadlineMs, candidate);
  if (conservative < prev + toleranceMs) {
    return {
      deadlineMs: prev,
      changed: false,
      reason: "postpone_reset",
      ...clearPending,
    };
  }

  // Overlapping cron: second worker that reads after first CAS'd samples=1 must
  // NOT count as an independent pass until min gap elapses.
  const observedAt = pending!.observedAtMs;
  if (
    !Number.isFinite(observedAt) ||
    nowMs - observedAt < minGap
  ) {
    return {
      deadlineMs: prev,
      changed: false,
      reason: "postpone_pending",
      pendingPostpone: {
        candidateDeadlineMs: conservative,
        confirmSamples: pending!.confirmSamples,
        evidenceKey,
        observedAtMs: observedAt,
      },
    };
  }

  const samples = pending!.confirmSamples + 1;
  if (samples < required) {
    return {
      deadlineMs: prev,
      changed: false,
      reason: "postpone_pending",
      pendingPostpone: {
        candidateDeadlineMs: conservative,
        confirmSamples: samples,
        evidenceKey,
        observedAtMs: nowMs,
      },
    };
  }

  return {
    deadlineMs: conservative,
    changed: true,
    reason: "postponed",
    ...clearPending,
  };
}

export function isJitDepartureDue(input: {
  deadlineMs: number;
  scheduledAtMs: number;
  nowMs: number;
}): { due: boolean; pastPickup: boolean } {
  if (!Number.isFinite(input.deadlineMs) || !Number.isFinite(input.scheduledAtMs)) {
    return { due: false, pastPickup: false };
  }
  const pastPickup = input.nowMs > input.scheduledAtMs;
  const due = input.nowMs >= input.deadlineMs || pastPickup;
  return { due, pastPickup };
}

export type DriverAvailabilityClass =
  | "available"
  | "on_active_journey"
  | "routing_api_failure"
  | "stale_location"
  | "offline"
  | "unreachable"
  | "missing_location";

/**
 * Phase 4/5 integration boundary.
 * Phase 4 default: arm_exclusive_nro (keeps acknowledgement).
 * Phase 5 will insert arm_ack (45s) before activate_now.
 */
export type ConfirmedActivationDecision =
  | {
    action: "wait";
    deadlineMs: number;
    source: "jit" | "fixed_fallback";
    kind: string;
  }
  | {
    action: "arm_exclusive_nro";
    deadlineMs: number;
    source: "jit" | "fixed_fallback";
    kind: string;
    phase5AckDeadlineAtMs: null;
  }
  | {
    /** Forbidden in production — decide* never returns this. */
    action: "activate_now";
    deadlineMs: number;
    source: "jit" | "fixed_fallback";
    kind: string;
    phase5AckDeadlineAtMs: null;
  }
  | {
    /** Phase 5: arm 45s departure acknowledgement (Heading to Pickup / Cancel). */
    action: "arm_ack";
    deadlineMs: number;
    source: "jit" | "fixed_fallback";
    kind: string;
    phase5AckDeadlineAtMs: number;
    countdownSeconds: number;
  }
  | {
    action: "conflict_rescue";
    reason: string;
  }
  | {
    action: "unavailable_rescue";
    reason: string;
    availability: DriverAvailabilityClass;
  }
  | {
    action: "hold_skip";
    reason: string;
  };

export const PHASE5_ACK_COUNTDOWN_SECONDS = 45 as const;

/**
 * Phase 5: departure_ack when enabled; otherwise Phase 4 ack_nro.
 * Never returns auto_en_route — en_route requires Heading to Pickup ack.
 */
export function resolveJitExecutionMode(
  config?: Pick<
    ScheduledJitActivationConfig,
    "autoActivateEnabled" | "departureAckEnabled"
  >,
): ScheduledJitExecutionMode {
  void config?.autoActivateEnabled;
  if (config?.departureAckEnabled === false) return "ack_nro";
  return "departure_ack";
}

export function decideConfirmedScheduledActivation(input: {
  nowMs: number;
  scheduledAtMs: number;
  jitDeadlineMs: number | null;
  fixedFallbackDue: boolean;
  fixedFallbackActivationAtMs: number;
  fixedFallbackKind: string;
  intentionallyHeld: boolean;
  holdReason?: string | null;
  activeJourneyThreatensCommitment: boolean;
  activeJourneyThreatReason?: string;
  /**
   * Compatible active journey that still meets early-arrival target.
   * Wait / reassess after completion — do not arm Phase 5 countdown yet.
   */
  deferForCompatibleActiveJourney?: boolean;
  availabilityClass: DriverAvailabilityClass;
  executionMode: ScheduledJitExecutionMode;
  /** Phase 5 countdown seconds (default 45). */
  departureAckCountdownSeconds?: number;
}): ConfirmedActivationDecision {
  if (input.intentionallyHeld) {
    return {
      action: "hold_skip",
      reason: String(input.holdReason ?? "intentional_hold"),
    };
  }
  if (input.activeJourneyThreatensCommitment) {
    return {
      action: "conflict_rescue",
      reason: String(input.activeJourneyThreatReason ?? "active_journey_conflict"),
    };
  }

  const hasJitDeadline =
    input.jitDeadlineMs != null && Number.isFinite(input.jitDeadlineMs);
  const dueFromJit = hasJitDeadline &&
    isJitDepartureDue({
      deadlineMs: input.jitDeadlineMs as number,
      scheduledAtMs: input.scheduledAtMs,
      nowMs: input.nowMs,
    }).due;

  // Fixed Local/Long is fallback only when no valid dynamic deadline exists.
  // A later/earlier JIT stamp must never be replaced by T−11 while present.
  const due = dueFromJit || (!hasJitDeadline && input.fixedFallbackDue);
  const deadlineMs = hasJitDeadline
    ? (input.jitDeadlineMs as number)
    : input.fixedFallbackActivationAtMs;
  const source: "jit" | "fixed_fallback" = hasJitDeadline ? "jit" : "fixed_fallback";
  const kind = hasJitDeadline ? "jit" : input.fixedFallbackKind;

  if (!due) {
    return {
      action: "wait",
      deadlineMs,
      source,
      kind,
    };
  }

  // Compatible stacked/active journey: keep assignment, wait to reassess after dropoff.
  // Do not start the 45s departure countdown while completing a compatible journey.
  if (input.deferForCompatibleActiveJourney) {
    return {
      action: "wait",
      deadlineMs,
      source,
      kind: "defer_compatible_active_journey",
    };
  }

  // Offline/stale/unreachable still ARM acknowledgement — reconnect within countdown.
  // Do NOT premature rescue before acknowledgement opportunity.
  void input.availabilityClass;

  if (input.executionMode === "departure_ack") {
    const countdown = Math.max(
      1,
      Math.floor(
        input.departureAckCountdownSeconds ?? PHASE5_ACK_COUNTDOWN_SECONDS,
      ),
    );
    return {
      action: "arm_ack",
      deadlineMs,
      source,
      kind,
      phase5AckDeadlineAtMs: input.nowMs + countdown * 1000,
      countdownSeconds: countdown,
    };
  }

  // Phase 4 fallback: exclusive NRO (lockedDriverResponseMinutes expiry).
  return {
    action: "arm_exclusive_nro",
    deadlineMs,
    source,
    kind,
    phase5AckDeadlineAtMs: null,
  };
}

/** Classify availability for activation decisions. */
export function classifyDriverAvailabilityForJit(input: {
  presenceStatus: string | null | undefined;
  locationFresh: boolean;
  locationReason: string;
  hasActiveJourney: boolean;
  routingFailedWithFreshLocation: boolean;
}): DriverAvailabilityClass {
  if (input.hasActiveJourney) return "on_active_journey";
  const status = String(input.presenceStatus ?? "").trim().toLowerCase();
  if (status === "offline" || status === "") {
    if (input.locationReason === "missing_presence" || status === "offline") {
      return status === "offline" ? "offline" : "unreachable";
    }
  }
  if (!input.locationFresh) {
    if (input.locationReason === "stale_heartbeat") return "stale_location";
    if (input.locationReason === "missing_coords") return "missing_location";
    if (input.locationReason === "missing_presence") return "unreachable";
    return "stale_location";
  }
  if (input.routingFailedWithFreshLocation) return "routing_api_failure";
  if (status && status !== "online" && status !== "on_trip") {
    return "offline";
  }
  return "available";
}
