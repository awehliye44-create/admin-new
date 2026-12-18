import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolveBookingPayerOwnership } from "../../functions/create-trip-after-payment/lib/bookingPayerOwnership.ts";
import { canReopenGuestCheckout } from "../../functions/create-guest-payment-intent/lib/guestCheckoutReopen.ts";
import { MAX_ESTIMATE_WAYPOINTS, validateEstimateRoute } from "../../functions/estimate-fare/lib/routeRequestGuard.ts";

Deno.test("a booking is created only from the caller's own payment", () => {
  const me = "user-a";
  assertEquals(resolveBookingPayerOwnership({ callerUserId: me, orderPayerUserId: me, sessionPayerUserId: me }).ok, true);
  assertEquals(resolveBookingPayerOwnership({ callerUserId: me, orderPayerUserId: "", sessionPayerUserId: me }).ok, true);
  assertEquals(resolveBookingPayerOwnership({ callerUserId: me, orderPayerUserId: "user-b", sessionPayerUserId: "" }).ok, false);
  assertEquals(resolveBookingPayerOwnership({ callerUserId: me, orderPayerUserId: me, sessionPayerUserId: "user-b" }).ok, false);
  assertEquals(resolveBookingPayerOwnership({ callerUserId: me, orderPayerUserId: "", sessionPayerUserId: "" }).ok, false);
});

Deno.test("a typed phone number never reopens an existing guest checkout", () => {
  assertEquals(canReopenGuestCheckout({ identityFromSignedToken: false, resolvedWaId: "447700900000", existingWaId: "447700900000" }), false);
  assertEquals(canReopenGuestCheckout({ identityFromSignedToken: true, resolvedWaId: "447700900000", existingWaId: "447700900000" }), true);
  assertEquals(canReopenGuestCheckout({ identityFromSignedToken: true, resolvedWaId: "447700900000", existingWaId: "447700900111" }), false);
  assertEquals(canReopenGuestCheckout({ identityFromSignedToken: true, resolvedWaId: "447700900000", existingWaId: "" }), false);
});

Deno.test("fare estimates send only real coordinates and capped stops to routing", () => {
  const base = { pickup_lat: 52.04, pickup_lng: -0.76, dropoff_lat: 52.0, dropoff_lng: -0.7 };
  assertEquals(validateEstimateRoute({ ...base, waypoints: undefined }).ok, true);
  assertEquals(validateEstimateRoute({ ...base, waypoints: [{ lat: 52.01, lng: -0.75 }] }).ok, true);
  assertEquals(validateEstimateRoute({ ...base, pickup_lat: 123, waypoints: null }).ok, false);
  assertEquals(validateEstimateRoute({ ...base, dropoff_lng: "x", waypoints: null }).ok, false);
  assertEquals(validateEstimateRoute({ ...base, waypoints: [{ lat: 52.01 }] }).ok, false);
  const tooMany = Array.from({ length: MAX_ESTIMATE_WAYPOINTS + 1 }, () => ({ lat: 52, lng: -0.7 }));
  assertEquals(validateEstimateRoute({ ...base, waypoints: tooMany }).ok, false);
});
