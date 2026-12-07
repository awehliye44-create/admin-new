/**
 * Production smoke fixture hygiene lock (2026-12-07, directive §1).
 *
 * 65 `dispatching` payment_sessions (Aug–Sep 2026) were smoke/probe fixtures that were
 * never cleaned up and looked like financial records. Locks:
 *  1. waitingGeofenceDeploySmoke.cjs registers every fixture it creates, removes them from
 *     a finally block, on SIGINT/SIGTERM and on fatal errors, and sweeps stale residue
 *     from interrupted earlier runs at startup.
 *  2. Session deletion is bounded to id + fixture marker + synthetic order id.
 *  3. The fixture-cleanup migration is id-bounded with in-transaction predicate/dependency
 *     assertions and a full-row archive; the detection ignores non-provider payment models.
 *
 * If these fail, fix the code — never delete or soften the lock.
 */
import { assert, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";

const here = new URL(".", import.meta.url).pathname;
const read = (rel: string) => Deno.readTextFileSync(`${here}../../../${rel}`);

Deno.test("smoke script guarantees fixture cleanup (finally, signals, fatal, stale sweep)", () => {
  const src = read("scripts/waitingGeofenceDeploySmoke.cjs");
  assertStringIncludes(src, "const created = { sessions: [], trips: [] };");
  assertStringIncludes(src, "if (res.ok) created.sessions.push(sessionId);");
  assertStringIncludes(src, "created.trips.push(tripId);");
  assertStringIncludes(src, "created.trips.push(tripId2);");
  assertStringIncludes(src, "await sweepStaleFixtures();");
  assert(/finally \{\s*await cleanupFixtures\(/.test(src), "cleanup must run from finally");
  assertStringIncludes(src, "for (const sig of ['SIGINT', 'SIGTERM'])");
  assertStringIncludes(src, "await cleanupFixtures('fatal')");
  // In-run failures must throw (so finally runs) — never process.exit mid-run.
  const runBody = src.slice(src.indexOf("async function run() {"), src.indexOf("async function main() {"));
  assert(!runBody.includes("process.exit("), "run() must not call process.exit");
  assert(runBody.includes("abort('create_payment_session'"));
});

Deno.test("smoke session deletion is bounded to the fixture identity", () => {
  const src = read("scripts/waitingGeofenceDeploySmoke.cjs");
  assertStringIncludes(
    src,
    "?id=eq.${sessionId}&metadata->>cursor_smoke=eq.true&provider_order_id=eq.smoke-order-${sessionId}",
  );
  assertStringIncludes(src, "provider_order_id: `smoke-order-${sessionId}`");
  assertStringIncludes(src, "metadata: { cursor_smoke: true, tag }");
});

Deno.test("fixture cleanup migration is id-bounded, asserted and archived; detection excludes cash", () => {
  const mig = read("supabase/migrations/20270310182000_payment_sessions_fixture_cleanup_and_detection.sql");
  assertStringIncludes(mig, "v_expected constant int := 65;");
  assertStringIncludes(mig, "RAISE EXCEPTION 'fixture predicate matched % rows, expected % — aborting'");
  assertStringIncludes(mig, "RAISE EXCEPTION 'fixture sessions have % financial dependent rows — aborting'");
  assertStringIncludes(mig, "INSERT INTO public.payment_sessions_fixture_cleanup_archive");
  assertStringIncludes(mig, "DELETE FROM public.payment_sessions ps WHERE ps.id = ANY (v_ids);");
  assert(!/DELETE FROM public\.payment_sessions\s+WHERE\s+status/i.test(mig), "no status-wide delete");
  const det = mig.slice(mig.indexOf("ops_detect_invalid_provider_order_ids()"));
  assertStringIncludes(det, "ps.payment_provider = 'revolut'");
  assertStringIncludes(det, "RETURN jsonb_build_object('invalid_provider_order_ids', v_count + v_fixture);");
  assert(!det.includes("sweep_revolut_stale_holds"), "detection must not touch the stale-hold sweep");
});
