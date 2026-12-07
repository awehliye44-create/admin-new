/**
 * DRAFT — proposed replacement for resolveFinalFarePence() in
 * _shared/tripInvoicePaymentStateSSOT.ts (see ../PHASE_BRIEF.txt §2B).
 *
 * final_customer_fare_pence excludes waiting charges by design (completion gate
 * 20270301140000: "waiting columns not already in final_customer"). The invoice
 * payment gate compared the Revolut capture (fare + waiting [+ tip]) against the
 * waiting-less value and flagged correct captures as overcollection.
 */

export interface PayableTripFields {
  final_customer_fare_pence?: number | null;
  final_fare_pence?: number | null;
  gross_fare_pence?: number | null;
  pickup_waiting_charge_pence?: number | null;
  stop_waiting_charge_pence?: number | null;
  total_waiting_charge_pence?: number | null;
}

function pos(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

export function waitingChargePence(trip: PayableTripFields): number {
  const split = pos(trip.pickup_waiting_charge_pence) + pos(trip.stop_waiting_charge_pence);
  return split > 0 ? split : pos(trip.total_waiting_charge_pence);
}

export function resolveFinalFarePenceDraft(trip: PayableTripFields): number {
  const customer = pos(trip.final_customer_fare_pence);
  if (customer > 0) {
    // Deliberately NOT max()-ed with final_fare_pence / gross_fare_pence: on
    // discounted trips those can exceed what the customer owes and would turn
    // a correct capture into a false PARTIALLY_PAID.
    return customer + waitingChargePence(trip);
  }
  return pos(trip.final_fare_pence) || pos(trip.gross_fare_pence) || 0;
}
