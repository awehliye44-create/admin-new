import { assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { resolveOfferPickupEtaSeconds } from "./offerPickupEta.ts";

Deno.test("idle driver with valid coordinates gets positive eta_seconds (haversine road-factor estimate)", () => {
  const sec = resolveOfferPickupEtaSeconds({
    isStacked: false,
    driverLat: 52.0406,
    driverLng: -0.7594,
    pickupLat: 52.045,
    pickupLng: -0.74,
  });
  assertEquals(typeof sec, "number");
  assertEquals((sec ?? 0) >= 180, true);
});

Deno.test("idle driver with missing or degenerate coordinates returns null (no guess)", () => {
  assertEquals(
    resolveOfferPickupEtaSeconds({
      isStacked: false,
      driverLat: null,
      driverLng: -0.7594,
      pickupLat: 52.045,
      pickupLng: -0.74,
    }),
    null,
  );
  assertEquals(
    resolveOfferPickupEtaSeconds({
      isStacked: false,
      driverLat: 0,
      driverLng: 0,
      pickupLat: 52.045,
      pickupLng: -0.74,
    }),
    null,
  );
  assertEquals(
    resolveOfferPickupEtaSeconds({
      isStacked: false,
      driverLat: 52.0406,
      driverLng: -0.7594,
      pickupLat: null,
      pickupLng: null,
    }),
    null,
  );
});

Deno.test("stacked offers always stay unmeasured (null) when no dependable ETA exists", () => {
  assertEquals(
    resolveOfferPickupEtaSeconds({
      isStacked: true,
      driverLat: 52.0406,
      driverLng: -0.7594,
      pickupLat: 52.045,
      pickupLng: -0.74,
    }),
    null,
  );
});

Deno.test("ETA estimator failure returns null and never throws or blocks offer delivery", () => {
  const sec = resolveOfferPickupEtaSeconds(
    {
      isStacked: false,
      driverLat: 52.0406,
      driverLng: -0.7594,
      pickupLat: 52.045,
      pickupLng: -0.74,
    },
    () => {
      throw new Error("simulated_eta_failure");
    },
  );
  assertEquals(sec, null);
});
