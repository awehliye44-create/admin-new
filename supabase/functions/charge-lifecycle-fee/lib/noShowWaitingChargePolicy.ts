export type NoShowFeeTrip = {
  status?: string | null;
  financial_outcome?: string | null;
  no_show_charge_pence?: number | null;
};

export function rejectsNoShowWaitingCharge(feeType: string, trip: NoShowFeeTrip): boolean {
  return feeType === "waiting_surcharge" && (
    String(trip.status ?? "").trim().toLowerCase() === "no_show"
    || String(trip.financial_outcome ?? "").trim().toUpperCase() === "NO_SHOW"
    || Number(trip.no_show_charge_pence ?? 0) > 0
  );
}