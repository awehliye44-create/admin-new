/**
 * Lock: promotion min-fare ride-only base + create-ride never trusts client discount
 * + CTAP atomic offer redemption before stamp.
 *
 * Run: deno test --no-check --allow-read supabase/tests/_shared/promotionMinFareAndRedemptionLock.test.ts
 * If this fails, fix the code — never delete or soften the lock.
 */
import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const read = (rel: string) => Deno.readTextFile(new URL(rel, import.meta.url));

Deno.test("create-ride ignores client discount_amount and resolves offer on ride fare", async () => {
  const src = await read("../../functions/create-ride/index.ts");
  assertStringIncludes(src, "never trust client discount_amount");
  assertStringIncludes(src, "eligiblePromotionRideFarePence");
  assertStringIncludes(src, "resolveBestOfferForTrip");
  assertStringIncludes(src, "consumeOfferForTrip");
  assertStringIncludes(src, "OFFER_CONSUME_FAILED");
  // Must not stamp client-supplied discount without server resolve.
  assert(!/discountPence\s*=\s*toPence\(\s*payload\.discount_amount/.test(src));
});

Deno.test("CTAP bookingPostCommit consumes campaign offer before stamp", async () => {
  const src = await read("../../functions/create-trip-after-payment/lib/bookingPostCommit.ts");
  assertStringIncludes(src, "consumeOfferForTrip");
  assertStringIncludes(src, 'phase: "before_stamp"');
  assertStringIncludes(src, "offer_consume_failed_no_stamp");
  assertStringIncludes(src, "eligiblePromotionRideFarePence");
  assertStringIncludes(src, "rideFareForPromo");
});

Deno.test("atomic consume_offer_for_trip migration serializes usage + idempotent ledger", async () => {
  const sql = await read("../../migrations/20270418140000_offer_redemption_consume_atomic.sql");
  assertStringIncludes(sql, "CREATE OR REPLACE FUNCTION public.consume_offer_for_trip");
  assertStringIncludes(sql, "FOR UPDATE");
  assertStringIncludes(sql, "idx_offer_redemptions_offer_trip_unique");
  assertStringIncludes(sql, "unique_violation");
  assertStringIncludes(sql, "total_usage_limit");
  assertEquals(/\bUPDATE\s+public\.trips\b/i.test(sql), false);
});

Deno.test("Admin OfferFormDialog stores GBP→pence and auto-syncs financial terms", async () => {
  const dialog = await Deno.readTextFile(
    new URL("../../../src/components/offers/OfferFormDialog.tsx", import.meta.url),
  );
  const terms = await Deno.readTextFile(
    new URL("../../../src/lib/offerFinancialTerms.ts", import.meta.url),
  );
  assertStringIncludes(dialog, "gbpMajorToPence");
  assertStringIncludes(dialog, "penceToGbpMajor");
  assertStringIncludes(dialog, "min_fare_gbp");
  assertStringIncludes(dialog, "buildOfferFinancialTerms");
  assertStringIncludes(dialog, "Financial terms (auto-generated from Discount)");
  assertStringIncludes(terms, "ONECAB-funded promotion");
  assertStringIncludes(terms, "Minimum ride fare:");
});

Deno.test("get-active-offer surfaces min_fare_not_met with dynamic message", async () => {
  const src = await read("../../functions/get-active-offer/index.ts");
  assertStringIncludes(src, 'reason: "min_fare_not_met"');
  assertStringIncludes(src, "buildOfferMinFareRequiredMessage");
  assertStringIncludes(src, "min_fare_required_message");
});

Deno.test("serverBookingDiscount uses eligible ride fare for min + discount base", async () => {
  const src = await read("../../functions/_shared/serverBookingDiscountSSOT.ts");
  assertStringIncludes(src, "eligiblePromotionRideFarePence");
  assertStringIncludes(src, "rideFarePence");
  const quote = await read(
    "../../functions/customer-receivable-booking-quote/lib/serverBookingQuoteIssue.ts",
  );
  assertStringIncludes(quote, "rideFarePence");
  assertStringIncludes(quote, "airport_charge_pence");
});

Deno.test("settlement promotion subsidy remains ONECAB-funded (driver earnings parity)", async () => {
  const settlement = await read("../../functions/_shared/tripSettlement.ts");
  assertStringIncludes(settlement, "platform_promotion_subsidy_pence");
  assertStringIncludes(settlement, "resolveLockedPromotionPence");
  const lock = await read("./settlementPromotionCommissionLock.test.ts");
  assertStringIncludes(lock, "resolve_trip_pre_promotion_ride_fare_pence");
});
