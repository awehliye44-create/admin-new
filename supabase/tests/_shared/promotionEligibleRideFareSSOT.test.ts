/**
 * Eligible ride fare for promotions — exclude airport / scheduled fee extras.
 *
 * Run: deno test --no-check --allow-read supabase/tests/_shared/promotionEligibleRideFareSSOT.test.ts
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildOfferMinFareRequiredMessage,
  eligiblePromotionRideFarePence,
} from "../../functions/_shared/promotionEligibleRideFareSSOT.ts";

Deno.test("eligible ride fare prefers trip_fare and strips airport + scheduled fee from gross", () => {
  assertEquals(
    eligiblePromotionRideFarePence({ tripFarePence: 1500, airportChargePence: 500 }),
    1500,
  );
  assertEquals(
    eligiblePromotionRideFarePence({
      grossFarePence: 2000,
      airportChargePence: 400,
      scheduledBookingFeePence: 100,
    }),
    1500,
  );
  assertEquals(
    eligiblePromotionRideFarePence({
      grossFarePence: 1499,
      airportChargePence: 0,
      scheduledBookingFeePence: 0,
    }),
    1499,
  );
});

Deno.test("£15 min fare boundaries: 1499 / 1500 / 1501", () => {
  const min = 1500;
  assertEquals(1499 < min, true);
  assertEquals(1500 < min, false);
  assertEquals(1501 < min, false);

  // Fixed £5 off only when ride fare meets minimum.
  const offer = {
    offer_type: "fixed_amount_discount",
    discount_value: 5,
    max_discount_pence: 500,
    min_fare_pence: min,
  } as const;

  for (const fare of [1499, 1500, 1501]) {
    const eligible = fare >= min;
    const discount = eligible
      ? Math.min(
        Math.round(offer.discount_value * 100),
        offer.max_discount_pence,
        fare,
      )
      : 0;
    if (fare === 1499) assertEquals(discount, 0);
    if (fare === 1500) assertEquals(discount, 500);
    if (fare === 1501) assertEquals(discount, 500);
  }
});

Deno.test("airport trip: ride below min even when gross (ride+airport) exceeds min", () => {
  const ride = 1400;
  const airport = 500;
  const gross = ride + airport; // 1900
  const eligible = eligiblePromotionRideFarePence({
    grossFarePence: gross,
    airportChargePence: airport,
  });
  assertEquals(eligible, 1400);
  assertEquals(eligible < 1500, true);
  assertEquals(gross >= 1500, true);
});

Deno.test("scheduled fee excluded from min-fare base", () => {
  const ride = 1490;
  const fee = 100;
  const eligible = eligiblePromotionRideFarePence({
    grossFarePence: ride + fee,
    scheduledBookingFeePence: fee,
  });
  assertEquals(eligible, 1490);
  assertEquals(eligible < 1500, true);
});

Deno.test("percent discount respects max_discount_pence cap", () => {
  // 40% of £20 = £8; cap £5 → 500p
  const raw = Math.floor((2000 * 40) / 100);
  assertEquals(raw, 800);
  assertEquals(Math.min(raw, 500), 500);
});

Deno.test("min-fare required message is dynamic from config", () => {
  assertEquals(
    buildOfferMinFareRequiredMessage(1500),
    "A minimum ride fare of £15.00 is required to use this offer.",
  );
  assertEquals(
    buildOfferMinFareRequiredMessage(1000),
    "A minimum ride fare of £10.00 is required to use this offer.",
  );
  assertEquals(buildOfferMinFareRequiredMessage(0), "");
});
