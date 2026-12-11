import { estimateEtaMinutes } from "../../_shared/scheduledDispatchConfig.ts";

export type OfferPickupEtaInput = {
  isStacked: boolean;
  driverLat?: number | null;
  driverLng?: number | null;
  pickupLat?: number | null;
  pickupLng?: number | null;
};

function parseValidCoordPair(
  lat: number | null | undefined,
  lng: number | null | undefined,
): { lat: number; lng: number } | null {
  if (lat == null || lng == null) return null;
  const nLat = Number(lat);
  const nLng = Number(lng);
  if (!Number.isFinite(nLat) || !Number.isFinite(nLng)) return null;
  if (nLat < -90 || nLat > 90 || nLng < -180 || nLng > 180) return null;
  if (nLat === 0 && nLng === 0) return null;
  return { lat: nLat, lng: nLng };
}

/**
 * Resolve dispatch offer pickup ETA in seconds without external network calls
 * and without ever blocking or throwing during offer delivery.
 *
 * - Idle offers: computes straight-line Haversine distance * road factor (1.45)
 *   divided by distance-banded conservative speed (estimateEtaMinutes), floored
 *   at 3 minutes (180 s). Pure in-memory math (<0.01 ms/offer).
 * - Stacked offers: always returns `null` (kept unmeasured because dispatch does
 *   not have a dependable live remaining current-trip ETA / unloading duration).
 * - Invalid coordinates or unexpected runtime errors: returns `null` (fail-open;
 *   never delays or blocks offer creation).
 */
export function resolveOfferPickupEtaSeconds(
  input: OfferPickupEtaInput,
  etaEstimator: typeof estimateEtaMinutes = estimateEtaMinutes,
): number | null {
  try {
    if (!input || input.isStacked) return null;

    const pickup = parseValidCoordPair(input.pickupLat, input.pickupLng);
    const driver = parseValidCoordPair(input.driverLat, input.driverLng);
    if (!pickup || !driver) return null;

    const etaMin = etaEstimator(driver.lat, driver.lng, pickup.lat, pickup.lng);
    if (etaMin == null || !Number.isFinite(etaMin) || etaMin <= 0) {
      return null;
    }
    const sec = Math.round(etaMin * 60);
    return sec > 0 ? sec : null;
  } catch {
    return null;
  }
}
