/**
 * LOCK — Option A: get_driver_standards_v2 + legacy-safe v1 standing fix.
 */
import {
  assert,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const MIGRATION_URL = new URL(
  "../../migrations/20270311103000_driver_standards_v2_and_v1_standing_fix.sql",
  import.meta.url,
);

Deno.test("Option A migration defines v2 with identical grants, access rules, measured denominators, and reviewed-only tag feedback", async () => {
  const sql = await Deno.readTextFile(MIGRATION_URL);
  assertStringIncludes(sql, "CREATE OR REPLACE FUNCTION public.get_driver_standards(");
  assertStringIncludes(sql, "CREATE OR REPLACE FUNCTION public.get_driver_standards_v2(");
  assertStringIncludes(
    sql,
    "REVOKE ALL ON FUNCTION public.get_driver_standards_v2(uuid, integer) FROM PUBLIC;",
  );
  assertStringIncludes(
    sql,
    "GRANT EXECUTE ON FUNCTION public.get_driver_standards_v2(uuid, integer) TO authenticated, service_role;",
  );
  assertStringIncludes(sql, "'on_time_measured_trips', v_on_time_measured_trips");
  assertStringIncludes(
    sql,
    "'pickup_reliability_measured_trips', v_pickup_reliability_measured_trips",
  );
  assertStringIncludes(sql, "t.driver_started_journey_to_pickup_at AS actual_journey_start_at");
  assertStringIncludes(sql, "rf.status = 'reviewed'");
  assert(!sql.includes("OR rf.rating >= 4"));
  assert(!sql.includes("ELSE btrim(rf.comment)"));
  assertStringIncludes(sql, "WHERE feedback_label IS NOT NULL");
  assertStringIncludes(sql, "LIMIT 3");
});

Deno.test("Admin useDriverStandards calls v2 and falls back to v1 only when v2 is unavailable", async () => {
  const src = await Deno.readTextFile(
    new URL("../../../src/hooks/useDriverStandards.ts", import.meta.url),
  );
  assertStringIncludes(src, "get_driver_standards_v2");
  assertStringIncludes(src, "PGRST202");
  assertStringIncludes(src, "42883");
  assertStringIncludes(src, "if (!isRpcUnavailableError(v2.error))");
  assertStringIncludes(src, "throw v2.error;");
});
