/**
 * Bounds what a fare-estimate caller may send to the metered routing provider:
 * real coordinates only and a capped number of stops.
 */
export const MAX_ESTIMATE_WAYPOINTS = 10;

export type RoutePoint = { lat: number; lng: number };

function isLat(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= -90 && value <= 90;
}

function isLng(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= -180 && value <= 180;
}

export function validateEstimateRoute(input: {
  pickup_lat: unknown;
  pickup_lng: unknown;
  dropoff_lat: unknown;
  dropoff_lng: unknown;
  waypoints: unknown;
}): { ok: true; waypoints: RoutePoint[] } | { ok: false; error: string } {
  if (!isLat(input.pickup_lat) || !isLng(input.pickup_lng)) {
    return { ok: false, error: "Invalid pickup coordinates" };
  }
  if (!isLat(input.dropoff_lat) || !isLng(input.dropoff_lng)) {
    return { ok: false, error: "Invalid dropoff coordinates" };
  }
  if (input.waypoints == null) return { ok: true, waypoints: [] };
  if (!Array.isArray(input.waypoints) || input.waypoints.length > MAX_ESTIMATE_WAYPOINTS) {
    return { ok: false, error: "Invalid stops" };
  }
  const waypoints: RoutePoint[] = [];
  for (const raw of input.waypoints) {
    const point = raw as { lat?: unknown; lng?: unknown } | null;
    if (!point || !isLat(point.lat) || !isLng(point.lng)) {
      return { ok: false, error: "Invalid stops" };
    }
    waypoints.push({ lat: point.lat, lng: point.lng });
  }
  return { ok: true, waypoints };
}
