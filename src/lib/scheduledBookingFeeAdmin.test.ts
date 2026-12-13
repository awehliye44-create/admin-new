import { describe, expect, it } from "vitest";
import {
  poundsToScheduledFeePence,
  validateScheduledBookingFeeAdmin,
} from "./scheduledBookingFeeAdmin";

describe("scheduledBookingFeeAdmin", () => {
  it("parses pounds to integer pence", () => {
    expect(poundsToScheduledFeePence("1.50")).toBe(150);
    expect(poundsToScheduledFeePence("0")).toBe(0);
    expect(poundsToScheduledFeePence("-1")).toBeNull();
    expect(poundsToScheduledFeePence("1.234")).toBeNull();
  });

  it("rejects enabled with zero amount", () => {
    expect(
      validateScheduledBookingFeeAdmin({ enabled: true, poundsText: "0.00" }).ok,
    ).toBe(false);
    expect(
      validateScheduledBookingFeeAdmin({ enabled: true, poundsText: "1.00" }),
    ).toEqual({ ok: true, enabled: true, pence: 100 });
  });
});
