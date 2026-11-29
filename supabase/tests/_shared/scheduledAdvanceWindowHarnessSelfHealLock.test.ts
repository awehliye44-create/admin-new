/**
 * PG harness baseline self-heal lock: if the baseline snapshot misses the
 * advance-window payment_session columns, a post-baseline migration must
 * recreate them before trips_enforce_scheduled_advance_window() runs.
 */
import { assert } from "https://deno.land/std@0.224.0/assert/mod.ts";

async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(new URL(`../../${rel}`, import.meta.url));
}

Deno.test("scheduled advance-window self-heal migration restores missing payment_session columns", async () => {
  const baseline = (await read("tests/ci/pg_harness_baseline.version")).trim();
  assert(baseline === "20270222140000");

  const sql = await read(
    "migrations/20270306100000_scheduled_advance_window_harness_self_heal.sql",
  );
  assert(sql.includes("ADD COLUMN IF NOT EXISTS advance_window_validated_at timestamptz"));
  assert(sql.includes("ADD COLUMN IF NOT EXISTS advance_window_validated_scheduled_at timestamptz"));
  assert(sql.includes("CREATE OR REPLACE FUNCTION public.trips_enforce_scheduled_advance_window()"));
  assert(sql.includes("advance_window_validated_at"));
  assert(sql.includes("advance_window_validated_scheduled_at"));
});
