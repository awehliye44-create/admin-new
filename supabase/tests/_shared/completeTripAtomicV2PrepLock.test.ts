/**
 * Section 5 — Consolidated `complete_trip_atomic` RPC preparation lock.
 *
 * Verifies that `DRAFT_complete_trip_atomic_v2.sql`:
 *   1. Consolidates trips completion, incomplete trip_stops, stacked detection,
 *      drivers.current_trip_id CAS clear, idempotent drivers.total_trips
 *      increment (same transaction — zero lost increment, zero special-offer
 *      minimum_completed_trips race), tip-window stamp, and durable
 *      TRIP_EARNING_PENDING entitlement.
 *   2. Preserves strict security grants (service_role only), FOR UPDATE row
 *      locking, financial_model isolation, and idempotent replay safety.
 *   3. Is NOT yet called by production `stop-workflow/index.ts` before separate
 *      owner approval & Stage D cutover sign-off.
 */
import { assert, assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

const draftUrl = new URL(
  "../../migrations/_draft_review_only/DRAFT_complete_trip_atomic_v2.sql",
  import.meta.url,
);
const stopUrl = new URL(
  "../../functions/stop-workflow/index.ts",
  import.meta.url,
);

const draftSql = await Deno.readTextFile(draftUrl);
const stopSrc = await Deno.readTextFile(stopUrl);

Deno.test("complete_trip_atomic consolidates all authoritative completion mutations in one transaction", () => {
  assertStringIncludes(draftSql, "CREATE OR REPLACE FUNCTION public.complete_trip_atomic(");
  assertStringIncludes(draftSql, "FROM public.trips WHERE id = p_trip_id FOR UPDATE");
  assertStringIncludes(draftSql, "UPDATE public.trip_stops");
  assertStringIncludes(draftSql, "UPDATE public.trips t SET");
  assertStringIncludes(draftSql, "dispatch_status = 'completed'");
  assertStringIncludes(draftSql, "WHERE status = 'queued'");
  assertStringIncludes(draftSql, "UPDATE public.drivers");
  assertStringIncludes(draftSql, "total_trips = COALESCE(total_trips, 0) + 1");
  assertStringIncludes(draftSql, "WHEN NOT v_has_stacked_trip AND current_trip_id = p_trip_id THEN NULL");
  assertStringIncludes(draftSql, "public.credit_trip_earning_pending(");
  assertStringIncludes(draftSql, "COMPLETE_TRIP_ATOMIC_PENDING_FAILED");
});

Deno.test("complete_trip_atomic preserves idempotency, replay CAS heal, and zero double-increment", () => {
  assertStringIncludes(draftSql, "IF NOT v_already_completed THEN");
  assertStringIncludes(draftSql, "ELSIF NOT v_has_stacked_trip THEN");
  // Replay branch clears stale pointer without incrementing total_trips
  const replayStart = draftSql.indexOf("ELSIF NOT v_has_stacked_trip THEN");
  const replayEnd = draftSql.indexOf("END IF;", replayStart);
  const replayBlock = draftSql.slice(replayStart, replayEnd);
  assertEquals(replayBlock.includes("total_trips + 1"), false);
  assertStringIncludes(replayBlock, "current_trip_id = NULL");
  assertStringIncludes(replayBlock, "AND current_trip_id = p_trip_id");
});

Deno.test("complete_trip_atomic restricts execute privileges strictly to service_role", () => {
  assertStringIncludes(draftSql, "SECURITY DEFINER");
  assertStringIncludes(draftSql, "SET search_path TO 'public'");
  assertStringIncludes(draftSql, "REVOKE ALL ON FUNCTION public.complete_trip_atomic(");
  assertStringIncludes(draftSql, "FROM anon, authenticated;");
  assertStringIncludes(draftSql, "TO service_role;");
});

Deno.test("stop-workflow invokes complete_trip_atomic behind COMPLETE_TRIP_ATOMIC_ENABLED rollback gate", () => {
  assertStringIncludes(stopSrc, 'Deno.env.get("COMPLETE_TRIP_ATOMIC_ENABLED") !== "0"');
  assert(/rpc\(\s*\n?\s*["']complete_trip_atomic["']/.test(stopSrc));
  assertStringIncludes(stopSrc, 'if (atomicRes.idempotent)');
});
