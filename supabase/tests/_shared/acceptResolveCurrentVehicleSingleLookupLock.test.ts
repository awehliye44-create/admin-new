/**
 * Lock: Accept eligibility uses single-lookup resolve_current_vehicle_id.
 * Partial unique index vehicles_one_current_per_driver makes multi-fallback obsolete.
 */
import {
  assertStringIncludes,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const MIGRATION = new URL(
  "../../migrations/20270308120000_accept_resolve_current_vehicle_single_lookup.sql",
  import.meta.url,
);

Deno.test("migration replaces resolve_current_vehicle_id with single index lookup", async () => {
  const src = await Deno.readTextFile(MIGRATION);
  assertStringIncludes(src, "CREATE OR REPLACE FUNCTION public.resolve_current_vehicle_id");
  assertStringIncludes(src, "vehicles_one_current_per_driver");
  assertStringIncludes(src, "LIMIT 1");
  // Legacy multi-scan fallbacks must not return in executable SQL.
  const bodyStart = src.indexOf("AS $$");
  const body = bodyStart >= 0 ? src.slice(bodyStart) : src;
  assertEquals(body.includes("v_count"), false);
  assertEquals(body.includes("is_trip_active"), false);
  assertEquals(body.includes("is_primary"), false);
  assertEquals(body.includes("approval_status"), false);
  assertStringIncludes(src, "GRANT EXECUTE ON FUNCTION public.resolve_current_vehicle_id");
});
