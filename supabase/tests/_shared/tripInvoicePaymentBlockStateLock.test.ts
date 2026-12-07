/**
 * Invoice payment-block architecture lock (2026-12-07).
 *
 *  1. Waiting charges are part of the authoritative payable exactly once
 *     (resolveFinalFarePence delegates to resolveCustomerPayablePenceForAudit).
 *  2. Genuine overcollection stays blocked; refund-reconciled captures are not
 *     double-penalised (refund subtracted from NET paid only).
 *  3. Block state is bounded, never terminal, cleared on eligibility, and never
 *     written through invoice_email_status.
 *  4. The sweep excludes CERTIFICATION_NON_PAYABLE and respects next_check_at.
 *
 * If these fail, fix the code — never delete or soften the lock.
 */
import { assert, assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  isInvoiceEmailAllowed,
  resolveFinalFarePence,
  resolveTripInvoicePaymentState,
} from "../../functions/_shared/tripInvoicePaymentStateSSOT.ts";
import {
  buildInvoiceBlockClear,
  buildInvoiceBlockUpdate,
  invoiceBlockNextCheckAt,
  isInvoiceBlockDue,
} from "../../functions/_shared/tripInvoiceBlockState.ts";

const T0 = new Date("2026-12-07T07:00:00.000Z");

function cardTrip(over: Record<string, unknown>) {
  return {
    id: "t",
    status: "completed",
    payment_method: "card",
    payment_status: "captured",
    financial_model: "PLATFORM_COLLECTED",
    ...over,
  };
}

function capture(pence: number) {
  return {
    paymentSessions: [{
      trip_id: "t",
      status: "trip_created",
      provider_state: "completed",
      captured_amount_pence: pence,
      authorised_amount_pence: pence,
      refunded_amount_pence: 0,
      provider_order_id: `ord-${pence}`,
    }],
    payments: [],
  };
}

// Production invariant (completion gate 20270301140000): final_fare_pence and
// gross_fare_pence INCLUDE waiting; final_customer_fare_pence EXCLUDES it.
Deno.test("waiting charge is part of the payable exactly once (40fee609: 903 + 32 = 935)", () => {
  const trip = cardTrip({
    final_customer_fare_pence: 903,
    final_fare_pence: 935,
    gross_fare_pence: 935,
    total_waiting_charge_pence: 32,
    pickup_waiting_charge_pence: 32,
  });
  assertEquals(resolveFinalFarePence(trip), 935);
  const s = resolveTripInvoicePaymentState({ trip, ...capture(935) });
  assertEquals(s.paymentClassification, "FULLY_PAID");
  assertEquals(s.authoritativePaidPence, 935);
  assertEquals(s.outstandingPence, 0);
  assert(isInvoiceEmailAllowed(s));
});

Deno.test("waiting + tip captured together → tip counted once, fully paid (612a8fcf: 1229 + 16 + 100 = 1345)", () => {
  const trip = cardTrip({
    final_customer_fare_pence: 1229,
    final_fare_pence: 1245,
    gross_fare_pence: 1245,
    total_waiting_charge_pence: 16,
    pickup_waiting_charge_pence: 16,
    tip_pence: 100,
  });
  assertEquals(resolveFinalFarePence(trip), 1245);
  const s = resolveTripInvoicePaymentState({ trip, ...capture(1345) });
  assertEquals(s.paymentClassification, "FULLY_PAID");
  assert(isInvoiceEmailAllowed(s));
});

Deno.test("genuine overcollection (740 captured vs 704 payable) stays blocked", () => {
  const trip = cardTrip({ final_customer_fare_pence: 704, final_fare_pence: 704, gross_fare_pence: 704 });
  assertEquals(resolveFinalFarePence(trip), 704);
  const s = resolveTripInvoicePaymentState({ trip, ...capture(740) });
  assertEquals(s.paymentClassification, "RECONCILIATION_REQUIRED");
  assertEquals(isInvoiceEmailAllowed(s), false);
});

Deno.test("after a 36p refund the 704 trip is eligible (refund not double-counted)", () => {
  const trip = cardTrip({ final_customer_fare_pence: 704, final_fare_pence: 704, gross_fare_pence: 704 });
  const s = resolveTripInvoicePaymentState({
    trip,
    paymentSessions: [{
      trip_id: "t",
      status: "trip_created",
      provider_state: "completed",
      captured_amount_pence: 740,
      authorised_amount_pence: 740,
      refunded_amount_pence: 36,
      provider_order_id: "ord-740",
    }],
    payments: [],
  });
  assertEquals(s.authoritativePaidPence, 704);
  assertEquals(s.refundedPence, 36);
  assertEquals(s.paymentClassification, "FULLY_PAID");
  assert(isInvoiceEmailAllowed(s));
});

Deno.test("discounted trip: payable follows final fare, not gross (no false shortfall)", () => {
  const trip = cardTrip({
    final_customer_fare_pence: 900,
    final_fare_pence: 900,
    gross_fare_pence: 1000,
    discount_pence: 100,
  });
  assertEquals(resolveFinalFarePence(trip), 900);
  const s = resolveTripInvoicePaymentState({ trip, ...capture(900) });
  assertEquals(s.paymentClassification, "FULLY_PAID");
});

Deno.test("legacy rows without final_fare_pence keep the historical fallback", () => {
  assertEquals(resolveFinalFarePence(cardTrip({ gross_fare_pence: 450 })), 450);
  assertEquals(resolveFinalFarePence(cardTrip({})), 0);
});

Deno.test("block backoff is bounded and never terminal", () => {
  assertEquals(invoiceBlockNextCheckAt(1, T0).getTime() - T0.getTime(), 15 * 60_000);
  assertEquals(invoiceBlockNextCheckAt(2, T0).getTime() - T0.getTime(), 60 * 60_000);
  assertEquals(invoiceBlockNextCheckAt(3, T0).getTime() - T0.getTime(), 6 * 3_600_000);
  assertEquals(invoiceBlockNextCheckAt(4, T0).getTime() - T0.getTime(), 24 * 3_600_000);
  assertEquals(invoiceBlockNextCheckAt(99, T0).getTime() - T0.getTime(), 24 * 3_600_000);
});

Deno.test("block update increments attempts, keeps first_at, clear resets scheduling", () => {
  const first = buildInvoiceBlockUpdate({}, "RECONCILIATION_REQUIRED: over", T0);
  assertEquals(first.invoice_payment_block_state, "payment_gate");
  assertEquals(first.invoice_payment_block_attempts, 1);
  assertEquals(first.invoice_payment_block_first_at, T0.toISOString());
  const later = new Date(T0.getTime() + 20 * 60_000);
  const second = buildInvoiceBlockUpdate(first, "RECONCILIATION_REQUIRED: over", later);
  assertEquals(second.invoice_payment_block_attempts, 2);
  assertEquals(second.invoice_payment_block_first_at, T0.toISOString());
  assertEquals(second.invoice_payment_block_next_check_at, new Date(later.getTime() + 3_600_000).toISOString());
  assert(!("invoice_email_status" in first));
  const clear = buildInvoiceBlockClear(later);
  assertEquals(clear.invoice_payment_block_state, null);
  assertEquals(clear.invoice_payment_block_next_check_at, null);
  assert(!("invoice_email_status" in clear));
});

Deno.test("sweep due predicate", () => {
  assert(isInvoiceBlockDue({}, T0));
  assert(isInvoiceBlockDue({ invoice_payment_block_next_check_at: T0.toISOString() }, T0));
  assert(!isInvoiceBlockDue({ invoice_payment_block_next_check_at: new Date(T0.getTime() + 1000).toISOString() }, T0));
});

Deno.test("source lock: handler + sweep wiring and migration contract", async () => {
  const handler = await Deno.readTextFile(new URL("../../functions/_shared/tripInvoice.ts", import.meta.url));
  assertStringIncludes(handler, "buildInvoiceBlockUpdate(");
  assertStringIncludes(handler, "buildInvoiceBlockClear(");
  assertStringIncludes(handler, "total_waiting_charge_pence: trip.total_waiting_charge_pence");
  const sweep = await Deno.readTextFile(new URL("../../functions/sweep-pending-trip-invoices/index.ts", import.meta.url));
  assertStringIncludes(sweep, "CERTIFICATION_NON_PAYABLE");
  assertStringIncludes(sweep, "invoice_payment_block_next_check_at.lte.");
  assertStringIncludes(sweep, "isInvoiceBlockDue(");
  assert(!/send_email|resend_email/.test(sweep), "sweep must never email");
  const mig = await Deno.readTextFile(
    new URL("../../migrations/20270310180000_trip_invoice_payment_block_state.sql", import.meta.url),
  );
  assertStringIncludes(mig, "invoice_payment_block_next_check_at");
  assertStringIncludes(mig, "IN ('payment_gate')");
  const ssot = await Deno.readTextFile(new URL("../../functions/_shared/tripInvoicePaymentStateSSOT.ts", import.meta.url));
  assertStringIncludes(ssot, "resolveCustomerPayablePenceForAudit({");
});
