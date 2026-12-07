// Customer payable — every component counted exactly once (directive 2026-12-07 10:23 §2).
//
// Field semantics established from production rows (207 completed trips, read-only audit 2026-12-07):
//   final_customer_fare_pence  post-discount ride fare, EXCLUDES waiting, EXCLUDES tip
//   final_fare_pence           post-discount ride fare INCLUDING waiting (14/14 completed trips with
//                              waiting: final_fare = final_customer_fare + waiting); modification deltas
//                              are already folded into both; tip is never inside either
//   gross_fare_pence           pre-discount fare (3 Aug-2026 rows carry gross in final_fare_pence —
//                              handled by the final_customer_fare branch)
//   tip_pence / tip_amount_pence   added on top (capture = final_fare + tip on all 9 tipped trips)
//   arrival_cancellation_fee   trip-level extra added by computeSettlementTotalPence
// Defect: with discount > 0 AND waiting > 0, resolveCustomerPayablePenceForAudit added waiting to
// final_fare_pence (which already contains it). 7 completed trips affected; see
// docs/customer_payable_waiting_double_count_impact_2026-12-07.md.
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  computeSettlementTotalPence,
  resolveCustomerPayablePenceForAudit,
} from "../../functions/_shared/extraPaymentRecoverySSOT.ts";
import {
  resolveFinalFarePence,
  resolveTripInvoicePaymentState,
} from "../../functions/_shared/tripInvoicePaymentStateSSOT.ts";

const payable = (trip: Record<string, unknown>, capturedPence: number | null = null) =>
  resolveCustomerPayablePenceForAudit({
    trip,
    settlementTotalPence: computeSettlementTotalPence(trip),
    capturedPence,
  });

// Production shapes (amounts verified against trips rows, 2026-12-07).
const MK_260716_016 = { // uncollected: 989 ride + 399 waiting, 32p promo
  final_fare_pence: 1388, final_customer_fare_pence: 989, gross_fare_pence: 989,
  discount_pence: 32, offer_discount_pence: 32, total_waiting_charge_pence: 399, pickup_waiting_charge_pence: 399,
  tip_pence: 0, tip_amount_pence: 0,
};
const MK_260708_008 = { // collected 698 = 680 + 18 waiting, 20p promo
  final_fare_pence: 698, final_customer_fare_pence: 680, gross_fare_pence: 698,
  discount_pence: 20, offer_discount_pence: 20, total_waiting_charge_pence: 18, pickup_waiting_charge_pence: 18,
};
const MK_260818_004 = { // Aug-2026 shape: final_fare carries GROSS, final_customer carries post-discount
  final_fare_pence: 500, final_customer_fare_pence: 480, gross_fare_pence: 500,
  discount_pence: 20, offer_discount_pence: 20,
};
const MK_261206_001 = { // waiting + tip, no discount
  final_fare_pence: 1245, final_customer_fare_pence: 1229, gross_fare_pence: 1245,
  total_waiting_charge_pence: 16, pickup_waiting_charge_pence: 16, tip_pence: 100, tip_amount_pence: 100,
};
const MK_261125_001 = { // destination modification +131 folded into fare
  final_fare_pence: 631, final_customer_fare_pence: 631, gross_fare_pence: 631,
  customer_modification_charge_pence: 131, modification_delta_pence: 131,
};

Deno.test("discount + waiting: waiting counted once — 1388, not 1787 (MK-260716-016)", () => {
  assertEquals(payable(MK_260716_016), 1388);
  assertEquals(payable(MK_260716_016, 0), 1388);
  assertEquals(resolveFinalFarePence({ id: "t", ...MK_260716_016 }), 1388);
});

Deno.test("discount + waiting, collected: payable equals capture with and without capture evidence", () => {
  assertEquals(payable(MK_260708_008), 698);
  assertEquals(payable(MK_260708_008, 698), 698);
});

Deno.test("discount + waiting + tip: fare once, waiting once, tip once", () => {
  const trip = { ...MK_260716_016, tip_pence: 150, tip_amount_pence: 150 };
  assertEquals(payable(trip), 1388 + 150);
  assertEquals(payable(trip, 1538), 1538);
});

Deno.test("waiting + tip without discount: final_fare (incl. waiting) + tip", () => {
  assertEquals(payable(MK_261206_001), 1345);
  assertEquals(payable(MK_261206_001, 1345), 1345);
});

Deno.test("discount without waiting, Aug-2026 gross-in-final_fare shape: post-discount customer fare", () => {
  assertEquals(payable(MK_260818_004), 480);
  assertEquals(payable(MK_260818_004, 480), 480);
});

Deno.test("legacy shape final_fare == final_customer_fare with separate waiting + discount: waiting added once", () => {
  const legacy = {
    final_fare_pence: 500, final_customer_fare_pence: 500, gross_fare_pence: 520,
    discount_pence: 20, total_waiting_charge_pence: 100,
  };
  assertEquals(payable(legacy), 600);
});

Deno.test("modification delta already folded into fare is not added again", () => {
  assertEquals(payable(MK_261125_001), 631);
  assertEquals(payable(MK_261125_001, 631), 631);
});

Deno.test("arrival cancellation extra counted once via settlement", () => {
  const trip = { final_fare_pence: 500, arrival_cancellation_applied: true, arrival_cancellation_fee: 300 };
  assertEquals(computeSettlementTotalPence(trip), 800);
  assertEquals(payable(trip), 800);
});

Deno.test("invoice state: correctly collected discount+waiting trip is FULLY_PAID with 0 outstanding", () => {
  const st = resolveTripInvoicePaymentState({
    trip: { id: "t", status: "completed", payment_method: "card", payment_status: "captured", ...MK_260708_008 },
    paymentSessions: [{ id: "s", trip_id: "t", status: "captured", provider_state: "COMPLETED", captured_amount_pence: 698, provider_order_id: "o" }],
  });
  assertEquals(st.finalFarePence, 698);
  assertEquals(st.outstandingPence, 0);
  assertEquals(st.paymentClassification, "FULLY_PAID");
});

Deno.test("invoice state: refund reconciling an over-capture to a discount+waiting fare is FULLY_PAID", () => {
  // MK-260815-029 shape: captured 982, refunded 266 → net 716 = final fare
  const st = resolveTripInvoicePaymentState({
    trip: { id: "t", status: "completed", payment_method: "card", final_fare_pence: 716, final_customer_fare_pence: 716, gross_fare_pence: 766, discount_pence: 50, customer_modification_charge_pence: 266 },
    paymentSessions: [{ id: "s", trip_id: "t", status: "captured", provider_state: "COMPLETED", captured_amount_pence: 982, refunded_amount_pence: 266, provider_order_id: "o" }],
  });
  assertEquals(st.paymentClassification, "FULLY_PAID");
  assertEquals(st.outstandingPence, 0);
});

Deno.test("production golden set: the seven affected completed trips resolve to final_fare (fcf + waiting)", () => {
  const golden: Array<[string, Record<string, unknown>, number]> = [
    ["MK-260708-008", MK_260708_008, 698],
    ["MK-260716-012", { final_fare_pence: 512, final_customer_fare_pence: 480, gross_fare_pence: 512, discount_pence: 20, total_waiting_charge_pence: 32 }, 512],
    ["MK-260716-016", MK_260716_016, 1388],
    ["MK-260716-017", { final_fare_pence: 1055, final_customer_fare_pence: 989, gross_fare_pence: 1055, discount_pence: 32, total_waiting_charge_pence: 66 }, 1055],
    ["MK-260719-006", { final_fare_pence: 527, final_customer_fare_pence: 480, gross_fare_pence: 480, discount_pence: 20, total_waiting_charge_pence: 47 }, 527],
    ["MK-260808-053", { final_fare_pence: 457, final_customer_fare_pence: 450, gross_fare_pence: 500, discount_pence: 50, total_waiting_charge_pence: 7 }, 457],
    ["MK-260815-028", { final_fare_pence: 800, final_customer_fare_pence: 788, gross_fare_pence: 875, discount_pence: 87, total_waiting_charge_pence: 12 }, 800],
  ];
  for (const [code, trip, expected] of golden) {
    assertEquals(payable(trip), expected, `${code} without capture`);
    assertEquals(payable(trip, expected), expected, `${code} with capture`);
  }
});
