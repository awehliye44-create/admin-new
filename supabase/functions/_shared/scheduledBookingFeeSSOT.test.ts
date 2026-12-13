/**
 * Scheduled booking fee SSOT locks.
 * If these fail, fix the code — never delete or soften the lock.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  clientSupportsScheduledBookingFee,
  isScheduledBookingMode,
  resolveScheduledBookingFeePence,
  scheduledBookingFeeFareDetailLine,
  validateScheduledBookingFeeConfig,
  SCHEDULED_BOOKING_FEE_CAPABILITY,
  SCHEDULED_BOOKING_FEE_LABEL,
} from "./scheduledBookingFeeSSOT.ts";
import { driverNetFromCustomerTotal } from "./airportChargeFareSplitSSOT.ts";
import { calculateTripSettlement } from "./tripSettlement.ts";

const ENABLED_SA = {
  scheduled_booking_fee_enabled: true,
  scheduled_booking_fee_pence: 150,
};

Deno.test("instant booking always resolves £0 scheduled fee", () => {
  assertEquals(
    resolveScheduledBookingFeePence({
      serviceArea: ENABLED_SA,
      isScheduled: false,
      clientSupportsFee: true,
    }),
    0,
  );
});

Deno.test("scheduled + disabled SA → £0", () => {
  assertEquals(
    resolveScheduledBookingFeePence({
      serviceArea: {
        scheduled_booking_fee_enabled: false,
        scheduled_booking_fee_pence: 150,
      },
      isScheduled: true,
      clientSupportsFee: true,
    }),
    0,
  );
});

Deno.test("scheduled + enabled + capability → fixed pence once", () => {
  assertEquals(
    resolveScheduledBookingFeePence({
      serviceArea: ENABLED_SA,
      isScheduled: true,
      clientSupportsFee: true,
    }),
    150,
  );
});

Deno.test("capability missing → £0 even when SA enabled", () => {
  assertEquals(
    resolveScheduledBookingFeePence({
      serviceArea: ENABLED_SA,
      isScheduled: true,
      clientSupportsFee: false,
    }),
    0,
  );
});

Deno.test("validation rejects negative / non-integer; enabled requires pence > 0", () => {
  assertEquals(validateScheduledBookingFeeConfig({ enabled: false, pence: -1 }).ok, false);
  assertEquals(validateScheduledBookingFeeConfig({ enabled: false, pence: 1.5 }).ok, false);
  assertEquals(validateScheduledBookingFeeConfig({ enabled: true, pence: 0 }).ok, false);
  assertEquals(validateScheduledBookingFeeConfig({ enabled: true, pence: 100 }).ok, true);
});

Deno.test("isScheduledBookingMode recognises booking_mode / when / scheduled_at", () => {
  assertEquals(isScheduledBookingMode({ bookingMode: "scheduled" }), true);
  assertEquals(isScheduledBookingMode({ when: "SCHEDULED" }), true);
  assertEquals(isScheduledBookingMode({ scheduledAt: "2026-12-14T10:00:00Z" }), true);
  assertEquals(isScheduledBookingMode({ bookingMode: "now" }), false);
});

Deno.test("clientSupportsScheduledBookingFee reads capability forms", () => {
  assertEquals(clientSupportsScheduledBookingFee(true), true);
  assertEquals(
    clientSupportsScheduledBookingFee([SCHEDULED_BOOKING_FEE_CAPABILITY]),
    true,
  );
  assertEquals(
    clientSupportsScheduledBookingFee({ [SCHEDULED_BOOKING_FEE_CAPABILITY]: true }),
    true,
  );
  assertEquals(clientSupportsScheduledBookingFee(undefined), false);
});

Deno.test("fare detail line uses locked label and omits zero", () => {
  assertEquals(scheduledBookingFeeFareDetailLine(0), null);
  const line = scheduledBookingFeeFareDetailLine(150);
  assertEquals(line?.label, SCHEDULED_BOOKING_FEE_LABEL);
  assertEquals(line?.amount_pence, 150);
});

Deno.test("platform retain: commissionable/driver_net exclude fee; airport still pass-through", () => {
  // Customer pays 1000 = 700 ride + 150 airport + 150 scheduled fee.
  const withFee = driverNetFromCustomerTotal({
    customerPence: 1000,
    airportPence: 150,
    scheduledBookingFeePence: 150,
    commissionPercent: 20,
  });
  assertEquals(withFee.commissionablePence, 700);
  assertEquals(withFee.commissionPence, 140);
  // driver_net = (700-140) + airport 150 = 710 — fee NOT added back.
  assertEquals(withFee.driverNetPence, 710);

  const airportOnly = driverNetFromCustomerTotal({
    customerPence: 850,
    airportPence: 150,
    scheduledBookingFeePence: 0,
    commissionPercent: 20,
  });
  assertEquals(airportOnly.commissionablePence, 700);
  assertEquals(airportOnly.driverNetPence, 710);
});

Deno.test("tripSettlement excludes scheduled fee from commissionable and driver entitlement", () => {
  const settlement = calculateTripSettlement({
    final_fare_pence: 1000,
    airport_charge_pence: 150,
    scheduled_booking_fee_pence: 150,
    tips_pence: 0,
    driver_tier_commission_percent: 20,
  });
  assertEquals(settlement.commissionable_fare_pence, 700);
  assertEquals(settlement.driver_net_pence, 560);
  // Airport pass-through is on driver_total, not driver_net entitlement alone.
  assertEquals(settlement.driver_total_earnings_pence, 710);
});
