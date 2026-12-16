import { describe, expect, it } from "vitest";
import { resolveConversionBroadcastEnabled } from "../../../supabase/functions/_shared/scheduledDispatchConfig.ts";
import {
  resolveTerminalPaymentDecision,
  type FarePricingFeeConfig,
  type TerminalTripEvidence,
} from "../../../supabase/functions/_shared/terminalFeeDecisionSSOT.ts";

const config: FarePricingFeeConfig = {
  cancellation_fee_pence: 0,
  cancellation_grace_period_minutes: 3,
  cancellation_apply_after_arrival_only: true,
  no_show_fee_pence: 450,
  no_show_wait_time_minutes: 5,
  no_show_apply_after_arrival_only: true,
  late_cancel_enabled: true,
  late_cancel_threshold_minutes: 30,
  late_cancel_fee_pence: 450,
  arrival_cancellation_enabled: false,
  arrival_cancellation_fee_pence: 0,
  arrival_cancellation_apply_after_free_waiting_expired: true,
  arrival_cancellation_after_arrival_only: true,
  free_waiting_minutes: 3,
};

const evidence: TerminalTripEvidence = {
  trip_id: "regression-trip",
  trip_status: "cancelled",
  started_at: null,
  arrived_at: null,
  free_wait_expires_at: null,
  cancelled_at: "2026-12-16T11:50:00Z",
  cancelled_by: "rider",
  scheduled_at: "2026-12-16T12:00:00Z",
  cancellation_grace_expires_at: null,
  driver_id: "assigned-driver",
  confirmed_driver_id: "assigned-driver",
  no_show_recorded: false,
  authorised_amount_pence: 750,
  previously_captured_amount_pence: 0,
  payment_session_id: "regression-session",
  provider: "revolut",
};

describe("preview type corrections preserve existing rules", () => {
  it("an explicit pricing hold cannot be opened by forceOpen", () => {
    expect(resolveConversionBroadcastEnabled({ currentBroadcastEnabled: false, forceOpen: true })).toBe(false);
  });

  it.each([true, null, undefined])("unheld broadcast %s remains enabled", (currentBroadcastEnabled) => {
    expect(resolveConversionBroadcastEnabled({ currentBroadcastEnabled })).toBe(true);
  });

  it.each(["searching", "searching_new_driver", "broadcasting"])("%s preserves authorisation instead of charging cancellation", (trip_status) => {
    const result = resolveTerminalPaymentDecision({ evidence: { ...evidence, trip_status }, config });
    expect(result.disposition_reason).toBe("SKIP_ACTIVE_OR_REMATCH");
    expect(result.capture_required_pence).toBe(0);
    expect(result.release_required_pence).toBe(0);
  });

  it("a terminal rider cancellation with a live assignment retains the configured late fee", () => {
    const result = resolveTerminalPaymentDecision({ evidence, config });
    expect(result.disposition_reason).toBe("LATE_PASSENGER_CANCELLATION");
    expect(result.capture_required_pence).toBe(450);
  });

  it("no-show captures only the fixed fare despite residual waiting evidence", () => {
    const result = resolveTerminalPaymentDecision({
      evidence: { ...evidence, trip_status: "no_show", no_show_recorded: true, pickup_waiting_counted_seconds: 1200 },
      config,
    });
    expect(result.disposition_reason).toBe("CUSTOMER_NO_SHOW");
    expect(result.capture_required_pence).toBe(450);
    expect(result.release_required_pence).toBe(300);
  });
});