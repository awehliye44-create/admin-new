/**
 * DRAFT tests — production rows observed read-only on 2026-12-07 (PHASE_BRIEF §1).
 * Run: deno test --allow-read --no-check supabase/drafts/invoice_payment_block_state/invoicePaymentBlockState.draft.test.ts
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/assert_equals.ts";
import { assert } from "https://deno.land/std@0.224.0/assert/assert.ts";
import {
  resolveTripInvoicePaymentState,
  type TripPaymentEvidenceTrip,
} from "../../functions/_shared/tripInvoicePaymentStateSSOT.ts";
import { resolveFinalFarePenceDraft } from "./resolveFinalFarePence.draft.ts";
import {
  buildInvoiceBlockClear,
  buildInvoiceBlockUpdate,
  invoiceBlockNextCheckAt,
  isInvoiceBlockDue,
} from "./tripInvoiceBlockState.draft.ts";

type Row = TripPaymentEvidenceTrip & {
  pickup_waiting_charge_pence?: number | null;
  stop_waiting_charge_pence?: number | null;
  total_waiting_charge_pence?: number | null;
  captured: number;
  authorised: number;
};

const base = {
  status: "completed",
  payment_collection_model: "PLATFORM_PREPAID",
  financial_model: "PLATFORM_COLLECTED",
  payment_status: "captured",
};

const rows: Record<string, Row> = {
  "0e582a2e": { ...base, id: "0e582a2e", payment_method: "CARD", final_customer_fare_pence: 704, final_fare_pence: 704, gross_fare_pence: 704, tip_pence: 0, captured: 740, authorised: 740 },
  "40fee609": { ...base, id: "40fee609", payment_method: "CARD", final_customer_fare_pence: 903, final_fare_pence: 935, gross_fare_pence: 935, pickup_waiting_charge_pence: 32, total_waiting_charge_pence: 32, tip_pence: 0, captured: 935, authorised: 880 },
  "9c2aa313": { ...base, id: "9c2aa313", payment_method: "APPLE_PAY", final_customer_fare_pence: 3087, final_fare_pence: 3095, gross_fare_pence: 3095, pickup_waiting_charge_pence: 8, total_waiting_charge_pence: 8, tip_pence: 0, captured: 3095, authorised: 3287 },
  "612a8fcf": { ...base, id: "612a8fcf", payment_method: "CARD", final_customer_fare_pence: 1229, final_fare_pence: 1245, gross_fare_pence: 1245, pickup_waiting_charge_pence: 16, total_waiting_charge_pence: 16, tip_pence: 100, tip_amount_pence: 100, captured: 1345, authorised: 749 },
  "a4305381": { ...base, id: "a4305381", payment_method: "CARD", payment_status: "authorized", final_customer_fare_pence: null, final_fare_pence: 0, gross_fare_pence: 0, tip_pence: 0, captured: 0, authorised: 0 },
};

function resolveWith(row: Row, finalFare: number) {
  // Feed the resolver the draft payable via final_customer_fare_pence so the
  // existing classification logic is exercised unchanged.
  return resolveTripInvoicePaymentState({
    trip: { ...row, final_customer_fare_pence: finalFare > 0 ? finalFare : null, final_fare_pence: finalFare, gross_fare_pence: finalFare },
    paymentSessions: row.captured > 0
      ? [{ id: `s-${row.id}`, trip_id: row.id, status: "captured", provider_state: "COMPLETED", authorised_amount_pence: row.authorised, captured_amount_pence: row.captured, refunded_amount_pence: null, provider_order_id: `o-${row.id}`, provider_capture_id: `c-${row.id}` }]
      : [],
    payments: [],
  });
}

Deno.test("current resolver (no waiting) blocks all five — reproduces production", () => {
  for (const row of Object.values(rows)) {
    const current = resolveTripInvoicePaymentState({
      trip: row,
      paymentSessions: row.captured > 0
        ? [{ id: `s-${row.id}`, trip_id: row.id, status: "captured", provider_state: "COMPLETED", authorised_amount_pence: row.authorised, captured_amount_pence: row.captured, refunded_amount_pence: null, provider_order_id: `o-${row.id}`, provider_capture_id: `c-${row.id}` }]
        : [],
      payments: [],
    });
    assertEquals(current.invoiceEligible, false, row.id);
    assertEquals(current.paymentClassification, "RECONCILIATION_REQUIRED", row.id);
  }
});

Deno.test("draft payable = final_customer + waiting; matches Revolut capture for the three representation cases", () => {
  assertEquals(resolveFinalFarePenceDraft(rows["40fee609"]), 935);
  assertEquals(resolveFinalFarePenceDraft(rows["9c2aa313"]), 3095);
  assertEquals(resolveFinalFarePenceDraft(rows["612a8fcf"]), 1245);
  assertEquals(resolveFinalFarePenceDraft(rows["0e582a2e"]), 704);
  assertEquals(resolveFinalFarePenceDraft(rows["a4305381"]), 0);
});

Deno.test("with draft payable: 3 become FULLY_PAID; genuine 36p overcollection and non-payable stay blocked", () => {
  for (const id of ["40fee609", "9c2aa313", "612a8fcf"]) {
    const s = resolveWith(rows[id], resolveFinalFarePenceDraft(rows[id]));
    assertEquals(s.paymentClassification, "FULLY_PAID", id);
    assertEquals(s.invoiceEligible, true, id);
    assertEquals(s.authoritativePaidPence, rows[id].captured, id);
  }
  const over = resolveWith(rows["0e582a2e"], 704);
  assertEquals(over.paymentClassification, "RECONCILIATION_REQUIRED");
  assert(String(over.blockReason).includes("740p exceeds final fare 704p"));
  const cert = resolveWith(rows["a4305381"], 0);
  assertEquals(cert.invoiceEligible, false);
  assertEquals(cert.blockReason, "Final fare could not be resolved for this trip");
});

Deno.test("block state: bounded backoff, never terminal, continues across checks, clears on eligibility", () => {
  const t0 = new Date("2026-12-07T06:00:00Z");
  const first = buildInvoiceBlockUpdate({}, "Collected 740p exceeds final fare 704p", t0);
  assertEquals(first.invoice_payment_block_attempts, 1);
  assertEquals(first.invoice_payment_block_first_at, t0.toISOString());
  assertEquals(first.invoice_payment_block_next_check_at, new Date("2026-12-07T06:15:00Z").toISOString());
  assertEquals(isInvoiceBlockDue(first, new Date("2026-12-07T06:10:00Z")), false);
  assertEquals(isInvoiceBlockDue(first, new Date("2026-12-07T06:15:00Z")), true);

  const t1 = new Date("2026-12-07T06:15:00Z");
  const second = buildInvoiceBlockUpdate(first, "same", t1);
  assertEquals(second.invoice_payment_block_attempts, 2);
  assertEquals(second.invoice_payment_block_first_at, t0.toISOString());
  assertEquals(second.invoice_payment_block_next_check_at, new Date("2026-12-07T07:15:00Z").toISOString());

  // Cap: attempt 10 still schedules a check (24 h), never null.
  const capped = invoiceBlockNextCheckAt(10, t0);
  assertEquals(capped.toISOString(), new Date("2026-12-08T06:00:00Z").toISOString());

  const cleared = buildInvoiceBlockClear(t1);
  assertEquals(cleared.invoice_payment_block_state, null);
  assertEquals(cleared.invoice_payment_block_next_check_at, null);
  assertEquals(isInvoiceBlockDue(cleared), true);
});

Deno.test("block state never touches invoice_email_status", () => {
  const u = buildInvoiceBlockUpdate({}, "x", new Date());
  assertEquals("invoice_email_status" in u, false);
  assertEquals("invoice_email_status" in buildInvoiceBlockClear(), false);
});
