import { describe, expect, it } from "vitest";
import {
  buildOfferBannerSubtitle,
  buildOfferFinancialTerms,
  buildOfferMinFareRequiredMessage,
  gbpMajorToPence,
  penceToGbpMajor,
} from "./offerFinancialTerms";

describe("offerFinancialTerms GBP↔pence", () => {
  it("converts GBP major to integer pence and back", () => {
    expect(gbpMajorToPence(15)).toBe(1500);
    expect(gbpMajorToPence(14.99)).toBe(1499);
    expect(gbpMajorToPence(5)).toBe(500);
    expect(penceToGbpMajor(1500)).toBe(15);
    expect(penceToGbpMajor(15)).toBe(0.15);
  });
});

describe("offerFinancialTerms copy", () => {
  const base = {
    offer_type: "fixed_amount_discount" as const,
    discount_value: 5,
    currency: "GBP",
    min_fare_pence: 1500,
    max_discount_pence: 500,
  };

  it("builds financial terms from structured config", () => {
    const terms = buildOfferFinancialTerms(base);
    expect(terms).toContain("£5.00 off the ride fare");
    expect(terms).toContain("£15.00");
    expect(terms).toContain("airport charges");
    expect(terms).toContain("ONECAB-funded");
  });

  it("builds banner subtitle with min fare", () => {
    expect(buildOfferBannerSubtitle(base)).toBe(
      "£5.00 off your ride. Minimum ride fare: £15.00",
    );
  });

  it("builds dynamic min-fare required message", () => {
    expect(buildOfferMinFareRequiredMessage(1500)).toBe(
      "A minimum ride fare of £15.00 is required to use this offer.",
    );
  });
});
