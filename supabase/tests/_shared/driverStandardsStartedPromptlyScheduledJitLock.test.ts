/**
 * Scheduled JIT / departure-ack must count as "started journey" for standards.
 * Airport-only driver_started_journey_to_pickup_at stays NULL by contract.
 */
import { assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;

Deno.test("standards migration prefers scheduled_jit_activated_at before started_at", async () => {
  const sql = await Deno.readTextFile(
    `${ROOT}supabase/migrations/20270310197000_standards_started_promptly_scheduled_jit.sql`,
  );
  assertStringIncludes(
    sql,
    "COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at)",
  );
  assertStringIncludes(
    sql,
    "COALESCE(t.driver_started_journey_to_pickup_at, t.scheduled_jit_activated_at, t.started_at, ro.responded_at)",
  );
  assertStringIncludes(sql, "Do NOT backfill that column");
});
