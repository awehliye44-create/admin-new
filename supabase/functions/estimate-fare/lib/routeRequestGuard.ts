/**
 * Bounds what a fare-estimate caller may send to the metered routing provider:
 * real coordinates only and a capped number of stops.
 * Numeric strings are accepted because some callers JSON-encode coordinates as strings.
 */
export const MAX_ESTIMATE_WAYPOINTS = 10;

export type RoutePoint = { lat: number; lng: number };

function asFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

function isLat(value: unknown): boolean {
  const n = asFiniteNumber(value);
  return n != null && n >= -90 && n <= 90;
}

function isLng(value: unknown): boolean {
  const n = asFiniteNumber(value);
  return n != null && n >= -180 && n <= 180;
}

function asPoint(lat: unknown, lng: unknown): RoutePoint | null {
  const parsedLat = asFiniteNumber(lat);
  const parsedLng = asFiniteNumber(lng);
  if (parsedLat == null || parsedLng == null) return null;
  if (!isLat(parsedLat) || !isLng(parsedLng)) return null;
  return { lat: parsedLat, lng: parsedLng };
}

export function validateEstimateRoute(input: {
  pickup_lat: unknown;
  pickup_lng: unknown;
  dropoff_lat: unknown;
  dropoff_lng: unknown;
  waypoints: unknown;
}): { ok: true; pickup: RoutePoint; dropoff: RoutePoint; waypoints: RoutePoint[] } | { ok: false; error: string } {
  const pickup = asPoint(input.pickup_lat, input.pickup_lng);
  if (!pickup) {
    return { ok: false, error: "Invalid pickup coordinates" };
  }
  const dropoff = asPoint(input.dropoff_lat, input.dropoff_lng);
  if (!dropoff) {
    return { ok: false, error: "Invalid dropoff coordinates" };
  }
  if (input.waypoints == null) {
    return { ok: true, pickup, dropoff, waypoints: [] };
  }
  if (!Array.isArray(input.waypoints) || input.waypoints.length > MAX_ESTIMATE_WAYPOINTS) {
    return { ok: false, error: "Invalid stops" };
  }
  const waypoints: RoutePoint[] = [];
  for (const raw of input.waypoints) {
    const point = raw as { lat?: unknown; lng?: unknown } | null;
    const parsed = point ? asPoint(point.lat, point.lng) : null;
    if (!parsed) {
      return { ok: false, error: "Invalid stops" };
    }
    waypoints.push(parsed);
  }
  return { ok: true, pickup, dropoff, waypoints };
}
