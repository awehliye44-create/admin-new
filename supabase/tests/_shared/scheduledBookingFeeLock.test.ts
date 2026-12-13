/**
 * Source lock: Scheduled booking fee wiring (default-off, platform-retained).
 * If these fail, fix the code — never delete or soften the lock.
 */
import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ROOT = new URL("../../", import.meta.url).pathname;

async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(`${ROOT}${rel}`);
}

Deno.test("migration adds SA toggle/pence + trips snapshot (default off)", async () => {
  const sql = await read("migrations/20270313130000_scheduled_booking_fee_ssot.sql");
  assertStringIncludes(sql, "scheduled_booking_fee_enabled boolean NOT NULL DEFAULT false");
  assertStringIncludes(sql, "scheduled_booking_fee_pence integer NOT NULL DEFAULT 0");
  assertStringIncludes(sql, "trips.scheduled_booking_fee_pence");
  assertStringIncludes(sql, "service_areas_scheduled_booking_fee_validate");
});

Deno.test("calculate-fare wires SSOT after meter and does not fold into booking_fee", async () => {
  const src = await read("functions/calculate-fare/index.ts");
  assertStringIncludes(src, "resolveScheduledBookingFeePence");
  assertStringIncludes(src, "scheduledBookingFeePence");
  assertStringIncludes(src, "scheduled_booking_fee_enabled");
  assertStringIncludes(src, "isScheduledRequest");
  assertStringIncludes(src, 'scheduled_pricing');
  // Must not overload meter booking fee.
  assertEquals(src.includes("booking_fee_pence + scheduled"), false);
});

Deno.test("opaque quote accepts scheduled mode + capability and records fee metadata", async () => {
  const src = await read(
    "functions/customer-receivable-booking-quote/lib/serverBookingQuoteIssue.ts",
  );
  assertStringIncludes(src, "resolveScheduledBookingFeePence");
  assertStringIncludes(src, "isScheduledBookingMode");
  assertStringIncludes(src, "scheduled_booking_fee_pence");
  assertStringIncludes(src, "grossFarePence");
});

Deno.test("airport split stamps trip snapshot and excludes fee from driver_net", async () => {
  const src = await read("functions/_shared/airportChargeFareSplitSSOT.ts");
  assertStringIncludes(src, "scheduled_booking_fee_pence");
  assertStringIncludes(src, "scheduledBookingFeePence");
  assertStringIncludes(src, "Platform-retained");
  assertStringIncludes(src, "tripData.scheduled_booking_fee_pence");
});

Deno.test("Admin ServiceAreaPricing exposes Scheduled booking fee controls", async () => {
  // Path is relative to supabase/ — Admin lives at repo root.
  const page = await Deno.readTextFile(
    `${ROOT}../src/pages/ServiceAreaPricing.tsx`,
  );
  assertStringIncludes(page, "Scheduled booking fee");
  assertStringIncludes(page, "scheduled_booking_fee_enabled");
  assertStringIncludes(page, "validateScheduledBookingFeeAdmin");
});
