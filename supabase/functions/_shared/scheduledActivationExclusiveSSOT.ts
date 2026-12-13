/**
 * Scheduled exclusive activation NRO + automatic nearby fallback SSOT.
 *
 * - Arm only the confirmed driver with a real ride_offers row.
 * - Push is the standard RIDE_OFFER / NEW_RIDE_OFFER path (INSERT trigger +
 *   optional Edge send with offer_id) — never SCHEDULED_COMMITMENT alone.
 * - Decline / expiry → convert same trip_id to instant nearby auto-dispatch.
 * - Never treat push delivery failure as a decline.
 */

import {
  buildScheduledUrgentConversionPatch,
  resolveConversionBroadcastEnabled,
} from "./scheduledDispatchConfig.ts";
import { DRIVER_NEW_RIDE_OFFER_DATA_TYPE } from "./rideOfferClientPushData.ts";
import { DRIVER_NEW_RIDE_OFFER_TITLE } from "./negotiationPushCopy.ts";
import { rideOfferPushBodyDriverNet } from "./driverOfferPushCopy.ts";
import { RIDE_OFFER_IOS_ALERT_SOUND } from "./rideOfferPushCopy.ts";
import { resolveCommittedOfferGross } from "./committedBookingOfferFareSSOT.ts";

export const SCHEDULED_ACTIVATION_EXCLUSIVE_REASON = {
  expiredOrDeclined: "scheduled_activation_nro_expired_or_declined",
  declinedImmediate: "scheduled_activation_nro_declined_immediate",
  expiredImmediate: "scheduled_activation_nro_expired_immediate",
  ineligibleBypass: "scheduled_activation_driver_ineligible_bypass",
  netUnavailableBypass: "scheduled_activation_net_unavailable_bypass",
  insertBlockedBypass: "scheduled_activation_offer_insert_blocked_bypass",
  /** Phase 5: 45s departure acknowledgement timed out after a presented opportunity. */
  acknowledgementTimeout: "acknowledgement_timeout",
  /**
   * Phase 5: authoritative deadline elapsed but the driver never received a
   * functional activation opportunity (no booking_received / presentation ACK).
   * Convert for the customer — do NOT hard-exclude the pre-confirmed driver.
   * Evidence: MK-261205-003 booking_received_miss + acknowledgement_timeout.
   */
  activationPresentationMiss: "activation_presentation_miss",
  /** Phase 5: driver tapped Cancel Booking during departure ack. */
  departureAckCancelled: "departure_ack_cancelled_by_driver",
  /** Bounded technical recovery window exhausted without arming — non-driver fault rescue. */
  technicalFailureExhausted: "scheduled_activation_technical_failure_exhausted",
} as const;

/**
 * Bounded operational recovery window for recoverable technical activation failures
 * (DB error, RPC timeout, network failure, schema mismatch, transient backend error).
 *
 * Confirmed drivers MUST retain their scheduled assignment while recovery can still
 * complete safely. Only when overdue exceeds the recovery window OR pickup is within
 * the pickup rescue cutoff do we fall back to the authoritative rescue policy — always
 * classified as non-driver fault with zero driver exclusion / ranking penalty.
 */
export const SCHEDULED_ACTIVATION_TECHNICAL_RECOVERY_WINDOW_MS = 180_000 as const;
export const SCHEDULED_ACTIVATION_PICKUP_RESCUE_CUTOFF_MS = 180_000 as const;

export type TechnicalActivationFailureDecision =
  | {
    action: "defer_retry_preserve_driver";
    reason: string;
    overdueMs: number;
    timeToPickupMs: number | null;
    excludeDriver: false;
  }
  | {
    action: "exhausted_rescue_non_driver_fault";
    reason: string;
    overdueMs: number;
    timeToPickupMs: number | null;
    excludeDriver: false;
    offerPresented: false;
  };

export function decideTechnicalActivationFailureAction(input: {
  nowMs: number;
  deadlineMs: number;
  scheduledAtMs?: number | null;
  technicalReason: string;
  recoveryWindowMs?: number;
  pickupRescueCutoffMs?: number;
}): TechnicalActivationFailureDecision {
  const recoveryWindowMs = Math.max(
    15_000,
    Math.floor(
      input.recoveryWindowMs ?? SCHEDULED_ACTIVATION_TECHNICAL_RECOVERY_WINDOW_MS,
    ),
  );
  const pickupRescueCutoffMs = Math.max(
    60_000,
    Math.floor(
      input.pickupRescueCutoffMs ?? SCHEDULED_ACTIVATION_PICKUP_RESCUE_CUTOFF_MS,
    ),
  );
  const overdueMs = Math.max(0, input.nowMs - input.deadlineMs);
  const timeToPickupMs =
    typeof input.scheduledAtMs === "number" && Number.isFinite(input.scheduledAtMs)
      ? input.scheduledAtMs - input.nowMs
      : null;

  const recoveryWindowExhausted = overdueMs >= recoveryWindowMs;
  const insidePickupRescueCutoff =
    timeToPickupMs != null && timeToPickupMs <= pickupRescueCutoffMs;

  if (recoveryWindowExhausted || insidePickupRescueCutoff) {
    return {
      action: "exhausted_rescue_non_driver_fault",
      reason: input.technicalReason,
      overdueMs,
      timeToPickupMs,
      excludeDriver: false,
      offerPresented: false,
    };
  }

  return {
    action: "defer_retry_preserve_driver",
    reason: input.technicalReason,
    overdueMs,
    timeToPickupMs,
    excludeDriver: false,
  };
}

/**
 * True when an exclusive rescue reason represents a system/technical non-driver fault.
 */
export function isNonDriverFaultExclusiveRescueReason(reason: string): boolean {
  const r = String(reason ?? "").trim();
  return (
    r === SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.netUnavailableBypass ||
    r === SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.insertBlockedBypass ||
    r === SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.technicalFailureExhausted ||
    r === SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.activationPresentationMiss ||
    r.includes("activation_presentation_miss") ||
    r.includes("technical_failure_exhausted") ||
    r.includes("net_unavailable") ||
    r.includes("insert_blocked")
  );
}

/**
 * Hard-exclude only after a genuine driver opportunity or intentional decline.
 * System-side presentation / arm failures must never permanently penalise the
 * pre-confirmed driver (MK-261205-003).
 */
export function shouldHardExcludeOnExclusiveRescue(input: {
  reason: string;
  /** True when ride_offers.ack_at or delivered_at proves the client presented. */
  offerPresented: boolean;
}): boolean {
  const reason = String(input.reason ?? "").trim();
  if (isNonDriverFaultExclusiveRescueReason(reason)) {
    return false;
  }
  if (
    reason === SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.acknowledgementTimeout ||
    reason.includes("acknowledgement_timeout")
  ) {
    return input.offerPresented === true;
  }
  // Genuine cancel / decline / hard ineligibility / Phase 4 NRO decline.
  return true;
}

/** Presentation proof = client booking_received ACK (not push send success). */
export function wasExclusiveActivationPresented(offer: {
  ack_at?: string | null;
  delivered_at?: string | null;
} | null | undefined): boolean {
  if (!offer) return false;
  return Boolean(offer.ack_at || offer.delivered_at);
}

/**
 * Resolve exclusive timeout reason + exclusion from presentation evidence.
 */
export function resolveExclusiveActivationTimeoutDisposition(input: {
  offerPresented: boolean;
}): {
  reason: string;
  excludeDriver: boolean;
  ackResolutionStatus: "timed_out";
} {
  if (input.offerPresented) {
    return {
      reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.acknowledgementTimeout,
      excludeDriver: true,
      ackResolutionStatus: "timed_out",
    };
  }
  return {
    reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.activationPresentationMiss,
    excludeDriver: false,
    ackResolutionStatus: "timed_out",
  };
}

export type ScheduledActivationTripFare = {
  driver_net_pence?: number | null;
  driver_net_before_tip_pence?: number | null;
  offered_driver_net_pence?: number | null;
  estimated_total_pence?: number | null;
  final_fare_pence?: number | null;
  final_customer_fare_pence?: number | null;
  gross_fare_pence?: number | null;
  locked_base_fare_pence?: number | null;
  authorised_amount_pence?: number | null;
  customer_modification_charge_pence?: number | null;
  fare_snapshot_json?: unknown;
  fare_breakdown?: unknown;
  discount_pence?: number | null;
  offer_discount_pence?: number | null;
  voucher_discount_pence?: number | null;
  promotion_discount_pence?: number | null;
  discount_source?: string | null;
  estimated_fare?: number | null;
  fare?: number | null;
  airport_charge_pence?: number | null;
  currency_code?: string | null;
  currency?: string | null;
  service_area_id?: string | null;
  pickup_address?: string | null;
  dropoff_address?: string | null;
  scheduled_at?: string | null;
  estimated_duration_minutes?: number | null;
  special_instructions?: string | null;
};

/**
 * Gross pence for commission preview only — never display as driver net.
 * Delegates to the committed booking offer fare SSOT so a stale fare_breakdown
 * (e.g. 500 beside a committed 480) can never become the commission base.
 */
export function resolveActivationGrossPenceForPreview(
  trip: ScheduledActivationTripFare,
): number | null {
  const resolved = resolveCommittedOfferGross(trip as never);
  return resolved.pence > 0 ? resolved.pence : null;
}

/**
 * Authoritative driver-net for exclusive activation.
 * Prefer computed preview from committed gross when present (MK-261113-004/005) —
 * a stale trip.driver_net_pence stamped from fare_breakdown (e.g. 450 beside
 * committed 480 → 432) must not win over recomputed SSOT.
 * Fall back to stamped nets only when no computed preview exists.
 * NEVER returns customer gross as net.
 */
export function resolveExclusiveActivationDriverNetPence(input: {
  trip: ScheduledActivationTripFare;
  /** Result of compute_driver_net_preview_from_gross — already commission-aware. */
  computedPreviewPence?: number | null;
}): number | null {
  const preview = Number(input.computedPreviewPence);
  if (Number.isFinite(preview) && preview > 0) return Math.round(preview);
  const stamped = [
    input.trip.driver_net_pence,
    input.trip.driver_net_before_tip_pence,
    input.trip.offered_driver_net_pence,
  ];
  for (const raw of stamped) {
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  }
  return null;
}

export function buildExclusiveActivationOfferSnapshot(input: {
  trip: ScheduledActivationTripFare & {
    id?: string;
    pickup_latitude?: number | null;
    pickup_longitude?: number | null;
    dropoff_latitude?: number | null;
    dropoff_longitude?: number | null;
    airport_charge_pence?: number | null;
  };
  confirmedDriverId: string;
  netPence: number;
  kind: string;
  expiresAtIso: string;
  /** Phase 5: marks Heading to Pickup / Cancel Booking presentation. */
  departureAcknowledgement?: boolean;
  ackNonce?: string | null;
}): Record<string, unknown> {
  const { trip, confirmedDriverId, netPence, kind, expiresAtIso } = input;
  const currency = String(trip.currency_code ?? trip.currency ?? "GBP").trim() || "GBP";
  // Airport on Phase 5 / exclusive activation (MK-261113-007): never silent zero.
  const airportRaw = trip.airport_charge_pence;
  const airportNum = Number(airportRaw);
  const hasAirport = airportRaw != null && Number.isFinite(airportNum);
  const airportState = hasAirport ? (airportNum > 0 ? "present" : "zero") : "unknown";
  const airportPence = airportState === "present" ? Math.round(airportNum) : 0;
  const journeyNet = airportState === "present"
    ? Math.max(0, Math.round(netPence) - airportPence)
    : airportState === "zero"
    ? Math.round(netPence)
    : null;
  return {
    scheduled_status: "awaiting_activation_accept",
    scheduled_at: trip.scheduled_at ?? null,
    dispatch_mode: "scheduled",
    is_scheduled: true,
    confirmed_driver_id: confirmedDriverId,
    pickup_address: trip.pickup_address ?? null,
    pickup_latitude: trip.pickup_latitude ?? null,
    pickup_longitude: trip.pickup_longitude ?? null,
    dropoff_address: trip.dropoff_address ?? null,
    dropoff_latitude: trip.dropoff_latitude ?? null,
    dropoff_longitude: trip.dropoff_longitude ?? null,
    estimated_duration_minutes: trip.estimated_duration_minutes ?? null,
    special_instructions: trip.special_instructions ?? null,
    driver_net_fare_pence: netPence,
    offered_driver_net_pence: netPence,
    driver_net_pence: netPence,
    driver_earnings_pence: netPence,
    driver_net_preview_pence: netPence,
    airport_charge_state: airportState,
    ...(airportState === "present"
      ? {
        airport_charge_pence: airportPence,
        driver_journey_net_pence: journeyNet,
        route_extra_items: [{ type: "airport", label: "Airport", amount_pence: airportPence }],
      }
      : airportState === "zero"
      ? { airport_charge_pence: 0, driver_journey_net_pence: journeyNet }
      : {}),
    negotiation_disabled: true,
    presets_enabled: false,
    scheduled_kind: kind,
    expires_at: expiresAtIso,
    currency_code: currency,
    currency,
    ...(input.departureAcknowledgement
      ? {
        departure_acknowledgement: true,
        departureAcknowledgement: true,
        accept_action: "heading_to_pickup",
        decline_action: "cancel_booking",
        ack_deadline_at: expiresAtIso,
        ack_nonce: input.ackNonce ?? null,
      }
      : {}),
  };
}

export function mergeExcludedDriverIds(
  existing: unknown,
  driverId: string | null | undefined,
): string[] {
  const out = new Set<string>();
  if (Array.isArray(existing)) {
    for (const id of existing) {
      const s = String(id ?? "").trim();
      if (s) out.add(s);
    }
  }
  const add = String(driverId ?? "").trim();
  if (add) out.add(add);
  return [...out];
}

export function buildExclusiveFailureConversionPatch(input: {
  nowIso: string;
  searchingExpiresAtIso: string;
  scheduledBroadcastAt?: string | null;
  excludeDriverId?: string | null;
  existingExcludedDriverIds?: unknown;
  maxExistingBroadcastRound?: number | null;
  maxBroadcastSequences?: number | null;
  /** Preserve airport / fare-enrich hold when currently false. */
  currentBroadcastEnabled?: boolean | null;
  /** Phase 5: stamp ack resolution when converting after timeout/cancel. */
  ackResolution?: {
    status: "timed_out" | "cancelled" | "declined";
    reason: string;
  } | null;
}): Record<string, unknown> {
  const excluded = mergeExcludedDriverIds(
    input.existingExcludedDriverIds,
    input.excludeDriverId,
  );
  const ackFields = input.ackResolution
    ? {
      scheduled_ack_status: input.ackResolution.status,
      scheduled_ack_resolved_at: input.nowIso,
      scheduled_ack_resolution_reason: input.ackResolution.reason,
    }
    : {};
  return {
    ...buildScheduledUrgentConversionPatch({
      nowIso: input.nowIso,
      searchingExpiresAtIso: input.searchingExpiresAtIso,
      maxExistingBroadcastRound: input.maxExistingBroadcastRound,
      maxBroadcastSequences: input.maxBroadcastSequences,
      broadcastEnabled: resolveConversionBroadcastEnabled({
        currentBroadcastEnabled: input.currentBroadcastEnabled,
      }),
    }),
    driver_id: null,
    confirmed_driver_id: null,
    scheduled_broadcast_at: input.scheduledBroadcastAt ?? input.nowIso,
    commitment_time: null,
    scheduled_committed_at: null,
    excluded_driver_ids: excluded,
    // Invalidate dynamic JIT stamps so a later assignee cannot inherit them.
    scheduled_jit_activate_at: null,
    scheduled_jit_eta_minutes: null,
    scheduled_jit_eta_observed_at: null,
    scheduled_jit_distance_kind: null,
    scheduled_jit_eta_source: null,
    scheduled_jit_basis_scheduled_at: null,
    scheduled_jit_eta_spike_samples: 0,
    scheduled_jit_postpone_candidate_at: null,
    scheduled_jit_postpone_confirm_samples: 0,
    scheduled_jit_postpone_evidence_key: null,
    scheduled_jit_postpone_observed_at: null,
    scheduled_jit_pre_postpone_activate_at: null,
    ...ackFields,
  };
}

/** CAS statuses that may still be exclusive-armed when rescue runs. */
export const EXCLUSIVE_RESCUE_SCHEDULED_STATUSES = [
  "scheduled_committed",
  "driver_assigned",
  "awaiting_activation_accept",
] as const;

export function isExclusiveActivationArmedStatus(
  scheduledStatus: string | null | undefined,
): boolean {
  return String(scheduledStatus ?? "").trim().toLowerCase() === "awaiting_activation_accept";
}
