import { assert } from "https://deno.land/std@0.224.0/assert/mod.ts";

const INGEST_SRC = await Deno.readTextFile(
  new URL("../../functions/ingest-telemetry/index.ts", import.meta.url),
);
const CANCEL_TRIP_SRC = await Deno.readTextFile(
  new URL("../../functions/cancel-trip/index.ts", import.meta.url),
);

Deno.test("ingest-telemetry allowlists all Customer & Driver cancellation sheet span keys", () => {
  const requiredCancelKeys = [
    "open_tap_to_sheet_visible_ms",
    "sheet_visible_to_reasons_ready_ms",
    "reasons_ready_to_reason_selected_ms",
    "reason_selected_to_confirm_feedback_ms",
    "confirm_to_edge_start_ms",
    "cancel_edge_rtt_ms",
    "edge_end_to_dismissed_ms",
    "dismissed_to_nav_ready_ms",
    "open_to_dismissed_ms",
    "open_to_failure_ms",
    "cancel_technical_total_ms",
    "cancel_submit_to_ack_ms",
    "cancel_ack_to_next_screen_ms",
    "cancel_sheet_surface",
    "cancelled_by",
  ];
  for (const key of requiredCancelKeys) {
    assert(
      INGEST_SRC.includes(`"${key}"`),
      `ingest-telemetry ALLOWED_METADATA_KEYS must include ${key}`,
    );
  }
});

Deno.test("ingest-telemetry allowlists B2 restore-active-trip soft-skip observability keys", () => {
  const requiredB2Keys = [
    "b2_cohort_enabled",
    "b2_cohort_bucket",
    "b2_rollout_percent",
    "b2_skip_reason",
    "b2_decision",
    "consecutive_soft_skips",
    "trip_realtime_age_ms",
    "last_applied_age_ms",
  ];
  for (const key of requiredB2Keys) {
    assert(
      INGEST_SRC.includes(`"${key}"`),
      `ingest-telemetry ALLOWED_METADATA_KEYS must include ${key}`,
    );
  }
});

Deno.test("cancel-trip uses serveWithEdgeTiming for edge_cancel_trip and parallelises independent preflight reads", () => {
  assert(
    CANCEL_TRIP_SRC.includes('serveWithEdgeTiming("cancel-trip", corsHeaders'),
    "cancel-trip must wrap handler in serveWithEdgeTiming to emit edge_cancel_trip",
  );
  assert(
    CANCEL_TRIP_SRC.includes("const [tripRes, adminRoleRes, customerRes, driverRes] = await Promise.all(["),
    "cancel-trip must run independent trip/admin/customer/driver preflight lookups in parallel",
  );
  assert(
    CANCEL_TRIP_SRC.includes("resolveCancelTripCallerAuthority"),
    "cancel-trip must preserve #57 authoritative caller authority verification",
  );
  assert(
    CANCEL_TRIP_SRC.includes("disposeTerminalTripPayment"),
    "cancel-trip must preserve terminal payment disposition / fees / refunds",
  );
});
