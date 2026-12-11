import { assert } from "https://deno.land/std@0.168.0/testing/asserts.ts";

const MIGRATION_PATH =
  "supabase/migrations/20270311150000_driver_standards_timing_shadow_instrumentation.sql";

Deno.test("Release 2 shadow migration captures journey-start & ETA without scoring drivers and guards both driver & same-driver-new-offer reassignments", async () => {
  const sql = await Deno.readTextFile(MIGRATION_PATH);

  // Must NOT modify v1 or v2 Driver Standards scoring RPCs
  assert(!sql.includes("CREATE OR REPLACE FUNCTION public.get_driver_standards("));
  assert(!sql.includes("CREATE OR REPLACE FUNCTION public.get_driver_standards_v2("));

  // Must write strictly to shadow columns (NEVER trips.driver_started_journey_to_pickup_at or ride_offers.eta_seconds)
  assert(sql.includes("ADD COLUMN IF NOT EXISTS verified_journey_start_at timestamptz"));
  assert(sql.includes("ADD COLUMN IF NOT EXISTS estimated_pickup_eta_seconds integer"));
  assert(sql.includes("ADD COLUMN IF NOT EXISTS estimated_pickup_eta_source text"));
  assert(sql.includes("SET verified_journey_start_at = v_event_ts"));
  assert(!sql.includes("SET driver_started_journey_to_pickup_at ="), "shadow capture must never mutate trips.driver_started_journey_to_pickup_at");
  assert(!sql.includes("r.eta_seconds"), "shadow capture must never write ride_offers.eta_seconds");

  // Must guard both different-driver AND same-driver-new-offer reassignments via offer_id
  assert(sql.includes("ADD COLUMN IF NOT EXISTS offer_id uuid REFERENCES public.ride_offers(id)"));
  assert(sql.includes("driver_commitment_sessions.offer_id IS DISTINCT FROM EXCLUDED.offer_id"));
  assert(sql.includes("PERFORM public.stop_driver_commitment_session(r.trip_id, 'driver_reassigned')"));
  assert(sql.includes("PERFORM public.stop_driver_commitment_session(r.trip_id, 'offer_superseded')"));
  assert(sql.includes("p.accuracy_m AS presence_accuracy"));
});

Deno.test("auto-dispatch sends shadow estimated_pickup_eta_seconds (never eta_seconds) and keeps stacked offers unmeasured", async () => {
  const dispatchSrc = await Deno.readTextFile("supabase/functions/auto-dispatch/index.ts");
  assert(dispatchSrc.includes("estimated_pickup_eta_seconds: offerEtaSeconds"));
  assert(dispatchSrc.includes('estimated_pickup_eta_source: offerEtaSeconds != null ? "haversine_road_factor_v1" : null'));
  assert(!/\beta_seconds\s*:/.test(dispatchSrc), "auto-dispatch must not populate legacy eta_seconds during shadow Release 2");
});
