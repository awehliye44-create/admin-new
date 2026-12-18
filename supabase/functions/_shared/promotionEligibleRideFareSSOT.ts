/**
 * Promotion eligibility / discount base = original eligible RIDE fare only.
 * Exclude airport charges, scheduled booking fees, waiting, tips and other extras.
 * Used by campaign offers and personal vouchers.
 */

export function eligiblePromotionRideFarePence(input: {
  /** Gross / total quoted amount that may include airport + scheduled fee. */
  grossFarePence?: number | null;
  /** Ride / trip fare before extras when known (preferred). */
  tripFarePence?: number | null;
  airportChargePence?: number | null;
  scheduledBookingFeePence?: number | null;
}): number {
  const trip = Math.max(0, Math.floor(Number(input.tripFarePence) || 0));
  if (trip > 0) return trip;

  const gross = Math.max(0, Math.floor(Number(input.grossFarePence) || 0));
  const airport = Math.max(0, Math.floor(Number(input.airportChargePence) || 0));
  const fee = Math.max(0, Math.floor(Number(input.scheduledBookingFeePence) || 0));
  return Math.max(0, gross - airport - fee);
}

export function formatGbpFromPence(pence: number, currency = "GBP"): string {
  const major = Math.max(0, Math.round(Number(pence) || 0)) / 100;
  const sym = String(currency || "GBP").toUpperCase() === "GBP" ? "£" : `${currency} `;
  return `${sym}${major.toFixed(2)}`;
}

export function buildOfferMinFareRequiredMessage(
  minFarePence: number,
  currency = "GBP",
): string {
  if (!(minFarePence > 0)) return "";
  return `A minimum ride fare of ${formatGbpFromPence(minFarePence, currency)} is required to use this offer.`;
}
