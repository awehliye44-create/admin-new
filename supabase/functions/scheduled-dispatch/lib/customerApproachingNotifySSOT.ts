/**
 * CN2 — Driver approaching pickup eligibility (pure).
 * Reuses existing GPS + ETA — never issues Mapbox/Google requests.
 */
import {
  CN2_APPROACHING_MAX_DISTANCE_METERS,
  CN2_APPROACHING_MAX_ETA_MINUTES,
} from "../../_shared/customerLifecycleNotifyDurableSSOT.ts";

const EN_ROUTE = new Set([
  "en_route_to_pickup",
  "en_route",
  "enroute_to_pickup",
  "driver_en_route",
]);

const ARRIVED_OR_LATER = new Set([
  "arrived_at_pickup",
  "arrived",
  "at_pickup",
  "in_progress",
  "completed",
  "cancelled",
  "canceled",
  "no_show",
]);

export function haversineMeters(
  lat1: number,
  lng1: number,
  lat2: number,
  lng2: number,
): number {
  const toRad = (d: number) => (d * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export type ApproachingEligibilityInput = {
  tripStatus: string | null | undefined;
  arrivedAt?: string | null;
  driverLat: number | null | undefined;
  driverLng: number | null | undefined;
  pickupLat: number | null | undefined;
  pickupLng: number | null | undefined;
  /** GPS age in ms; reject when older than maxGpsAgeMs. */
  gpsAgeMs?: number | null;
  maxGpsAgeMs?: number;
  /** Authoritative ETA minutes from route cache / last_eta — must be fresh. */
  etaMinutes: number | null | undefined;
  etaFresh: boolean;
  nowMs?: number;
};

export type ApproachingEligibilityResult =
  | {
    eligible: true;
    distanceMeters: number;
    etaMinutes: number;
  }
  | {
    eligible: false;
    reason: string;
    distanceMeters?: number | null;
    etaMinutes?: number | null;
  };

/**
 * Gate: en_route ∧ ≤0.5 mi ∧ ETA≤2 ∧ fresh GPS/ETA ∧ not arrived.
 * Repeated threshold crossings are idempotent at the durable ledger layer.
 */
export function decideDriverApproachingEligibility(
  input: ApproachingEligibilityInput,
): ApproachingEligibilityResult {
  const status = String(input.tripStatus ?? "").trim().toLowerCase();
  if (ARRIVED_OR_LATER.has(status) || input.arrivedAt) {
    return { eligible: false, reason: "already_arrived" };
  }
  if (!EN_ROUTE.has(status)) {
    return { eligible: false, reason: "not_en_route" };
  }

  const maxAge = input.maxGpsAgeMs ?? 120_000;
  if (
    typeof input.gpsAgeMs === "number" &&
    Number.isFinite(input.gpsAgeMs) &&
    (input.gpsAgeMs < 0 || input.gpsAgeMs > maxAge)
  ) {
    return { eligible: false, reason: "stale_gps" };
  }

  const dLat = Number(input.driverLat);
  const dLng = Number(input.driverLng);
  const pLat = Number(input.pickupLat);
  const pLng = Number(input.pickupLng);
  if (
    ![dLat, dLng, pLat, pLng].every((n) => Number.isFinite(n)) ||
    Math.abs(dLat) > 90 ||
    Math.abs(pLat) > 90
  ) {
    return { eligible: false, reason: "missing_coords" };
  }

  const distanceMeters = haversineMeters(dLat, dLng, pLat, pLng);
  if (distanceMeters > CN2_APPROACHING_MAX_DISTANCE_METERS) {
    return {
      eligible: false,
      reason: "too_far",
      distanceMeters,
      etaMinutes: input.etaMinutes ?? null,
    };
  }

  if (!input.etaFresh) {
    return {
      eligible: false,
      reason: "stale_eta",
      distanceMeters,
      etaMinutes: input.etaMinutes ?? null,
    };
  }
  const eta = Number(input.etaMinutes);
  if (!Number.isFinite(eta) || eta < 0) {
    return {
      eligible: false,
      reason: "missing_eta",
      distanceMeters,
    };
  }
  if (eta > CN2_APPROACHING_MAX_ETA_MINUTES) {
    return {
      eligible: false,
      reason: "eta_too_high",
      distanceMeters,
      etaMinutes: eta,
    };
  }

  return { eligible: true, distanceMeters, etaMinutes: eta };
}

/** Pure oscillation model: crossing below threshold twice never creates a second logical event. */
export function approachingEventAlreadyClaimed(existingClaim: boolean): boolean {
  return existingClaim === true;
}
