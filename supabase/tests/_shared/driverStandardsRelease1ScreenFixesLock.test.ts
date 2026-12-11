import { assert, assertEquals } from "https://deno.land/std@0.168.0/testing/asserts.ts";
import { metricQualityLabel } from "../../../src/lib/driverStandardsTypes.ts";

const MIGRATION_PATH =
  "supabase/migrations/20270311140000_driver_standards_v2_screen_fixes.sql";

Deno.test("Release 1 migration updates get_driver_standards_v2 only (v1 untouched, zero raw cw.message, backward-compatible safe message)", async () => {
  const sql = await Deno.readTextFile(MIGRATION_PATH);

  // Legacy v1 must remain untouched
  assert(!sql.includes("CREATE OR REPLACE FUNCTION public.get_driver_standards("));

  // No schema/write instrumentation in Release 1
  assert(!sql.includes("ALTER TABLE "));
  assert(!sql.includes("commit_dispatch_wave"));
  assert(!sql.includes("submit_driver_location_sample"));
  assert(!sql.includes("ro.driver_started_journey_to_pickup_at"));

  // Commitment reminders: full-period list, reconciled 1:1 count, trip_code, approved reason + safe compatibility message, NEVER raw cw.message
  assert(sql.includes("'trip_code', COALESCE("));
  assert(sql.includes("v_commitment_warning_count := jsonb_array_length(v_commitment_warnings);"));
  assert(sql.includes("'message', CASE cw.warning_type"));
  assert(!sql.includes("cw.message"), "raw stored cw.message must never be referenced or returned");

  // Reviewed-only multi-tag passenger feedback (max 3, zero PII)
  assert(sql.includes("unnest(string_to_array(rr.tag_segment, ',')) WITH ORDINALITY"));
  assert(sql.includes("WHEN 'excellent_service' THEN 'Excellent service'"));
  assert(sql.includes("WHEN 'clean_and_tidy_car' THEN 'Clean and tidy car'"));
  assert(sql.includes("WHEN 'friendly_driver' THEN 'Friendly driver'"));
  assert(sql.includes("WHEN 'smooth_and_comfortable_ride' THEN 'Smooth and comfortable ride'"));
  assert(sql.includes("WHEN 'great_route_and_navigation' THEN 'Great route and navigation'"));
  assert(sql.includes("WHEN 'long_wait_or_delay' THEN 'Long wait or delay'"));
  assert(sql.includes("AND rf.status = 'reviewed'"));
  assert(sql.includes("ORDER BY created_at DESC, id DESC, tag_ord ASC\n    LIMIT 3"));

  // Live refresh timestamp & copy + 5-trip display threshold vs >=50% warning banner coverage
  assert(sql.includes("v_last_updated_at := v_period_end;"));
  assert(sql.includes("'metrics_refresh_note', 'Updated from live trip records'"));
  assert(sql.includes("v_min_accepted_trips constant integer := 5;"));
  assert(sql.includes("AND v_pickup_reliability_measured_trips * 2 >= v_accepted_trips"));

  // Grants & access control preserved
  assert(sql.includes("REVOKE ALL ON FUNCTION public.get_driver_standards_v2(uuid, integer) FROM PUBLIC;"));
  assert(sql.includes("GRANT EXECUTE ON FUNCTION public.get_driver_standards_v2(uuid, integer) TO authenticated, service_role;"));
});

Deno.test("Admin acceptance quality thresholds match backend standing SSOT", () => {
  assertEquals(metricQualityLabel("acceptance", 92), "Excellent");
  assertEquals(metricQualityLabel("acceptance", 85), "Good");
  assertEquals(metricQualityLabel("acceptance", 73.9), "Needs Work");
  assertEquals(metricQualityLabel("acceptance", 69.9), "At Risk");
  assertEquals(metricQualityLabel("pickup", null), null);
});

Deno.test("Admin UI renders reviewed feedback empty copy, trip_code reminders without raw message, connectNulls=false, and RiderFeedback filter", async () => {
  const panel = await Deno.readTextFile("src/components/drivers/DriverStandardsPanel.tsx");
  assert(panel.includes("DRIVER_STANDARDS_COPY.noReviewedFeedback"));
  assert(panel.includes("connectNulls={false}"));
  assert(panel.includes("warning.trip_code"));
  assert(!panel.includes("warning.message"));

  const rf = await Deno.readTextFile("src/pages/RiderFeedback.tsx");
  assert(rf.includes("with_comments"));
  assert(rf.includes("driver_code"));
  assert(rf.includes("trip_code"));
});
