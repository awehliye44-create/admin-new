/**
 * Admin SSOT for campaign offer money display + customer-facing financial terms.
 * Discount amount (fixed) is GBP major; min fare and max cap are stored as integer pence.
 */

export type OfferFinancialTermsInput = {
  offer_type: "percent_discount" | "fixed_amount_discount" | string;
  discount_value: number;
  currency?: string;
  min_fare_pence: number;
  max_discount_pence: number | null;
  first_ride_only?: boolean;
  new_customer_only?: boolean;
};

export function penceToGbpMajor(pence: number | null | undefined): number {
  const p = Math.max(0, Math.round(Number(pence) || 0));
  return p / 100;
}

export function gbpMajorToPence(gbp: number | null | undefined): number {
  const n = Number(gbp);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.round(n * 100);
}

export function formatGbpFromPence(pence: number, currency = "GBP"): string {
  const major = penceToGbpMajor(pence);
  const sym = currency.toUpperCase() === "GBP" ? "£" : `${currency} `;
  return `${sym}${major.toFixed(2)}`;
}

export function formatGbpMajor(major: number, currency = "GBP"): string {
  const sym = currency.toUpperCase() === "GBP" ? "£" : `${currency} `;
  const n = Number(major);
  if (!Number.isFinite(n)) return `${sym}0.00`;
  return `${sym}${n.toFixed(2)}`;
}

/** Structured financial terms only — never free-typed money claims. */
export function buildOfferFinancialTerms(input: OfferFinancialTermsInput): string {
  const currency = (input.currency || "GBP").toUpperCase();
  const parts: string[] = [];

  if (input.offer_type === "percent_discount") {
    const pct = Number(input.discount_value);
    const pctLabel = Number.isInteger(pct) ? String(pct) : String(Math.round(pct * 100) / 100);
    parts.push(`${pctLabel}% off the ride fare`);
    if (input.max_discount_pence != null && input.max_discount_pence > 0) {
      parts.push(`maximum discount ${formatGbpFromPence(input.max_discount_pence, currency)}`);
    }
  } else {
    parts.push(`${formatGbpMajor(Number(input.discount_value) || 0, currency)} off the ride fare`);
  }

  if (input.min_fare_pence > 0) {
    parts.push(
      `minimum ride fare ${formatGbpFromPence(input.min_fare_pence, currency)} (airport charges, scheduled booking fees, waiting, tips and other extras excluded)`,
    );
  }

  if (input.first_ride_only) parts.push("first ride only");
  if (input.new_customer_only) parts.push("new customers only");

  parts.push("ONECAB-funded promotion — driver earnings unchanged");
  return parts.join(". ") + ".";
}

export function buildOfferMinFareRequiredMessage(
  minFarePence: number,
  currency = "GBP",
): string {
  if (minFarePence <= 0) return "";
  return `A minimum ride fare of ${formatGbpFromPence(minFarePence, currency)} is required to use this offer.`;
}

export function buildOfferBannerSubtitle(input: OfferFinancialTermsInput): string {
  const currency = (input.currency || "GBP").toUpperCase();
  const bits: string[] = [];
  if (input.offer_type === "percent_discount") {
    const pct = Number(input.discount_value);
    const pctLabel = Number.isInteger(pct) ? String(pct) : String(Math.round(pct * 100) / 100);
    bits.push(`${pctLabel}% off your ride`);
    if (input.max_discount_pence != null && input.max_discount_pence > 0) {
      bits.push(`up to ${formatGbpFromPence(input.max_discount_pence, currency)}`);
    }
  } else {
    bits.push(`${formatGbpMajor(Number(input.discount_value) || 0, currency)} off your ride`);
  }
  if (input.min_fare_pence > 0) {
    bits.push(`Minimum ride fare: ${formatGbpFromPence(input.min_fare_pence, currency)}`);
  }
  return bits.join(". ");
}
