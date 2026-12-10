import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { runExpireOffersRebroadcastBatch } from "./expireOffersRebroadcastRunner.ts";

const INDEX_SRC = await Deno.readTextFile(
  new URL("../index.ts", import.meta.url),
);
const MIGRATION_SRC = await Deno.readTextFile(
  new URL(
    "../../../migrations/20270310200000_expire_offers_active_negotiation_indexes.sql",
    import.meta.url,
  ),
);

Deno.test("expire-offers lock: all 3 negotiation timeout queries filter status IN (pending, countered)", () => {
  const customerExpiredBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("const { data: customerResponseExpired }"),
    INDEX_SRC.indexOf("const { data: counterResponseExpired }"),
  );
  assert(
    customerExpiredBlock.includes('.in("status", ["pending", "countered"])'),
    "customerResponseExpired query must filter status IN ('pending', 'countered')",
  );

  const counterExpiredBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("const { data: counterResponseExpired }"),
    INDEX_SRC.indexOf("const { data: graceExpiredOffers }"),
  );
  assert(
    counterExpiredBlock.includes('.in("status", ["pending", "countered"])'),
    "counterResponseExpired query must filter status IN ('pending', 'countered')",
  );

  const graceExpiredBlock = INDEX_SRC.slice(
    INDEX_SRC.indexOf("const { data: graceExpiredOffers }"),
    INDEX_SRC.indexOf("const { data: graceExpiredOffers }") + 600,
  );
  assert(
    graceExpiredBlock.includes('.in("status", ["pending", "countered"])'),
    "graceExpiredOffers query must filter status IN ('pending', 'countered')",
  );
});

Deno.test("expire-offers lock: preserves B1 singleton lease, budget, and fence guards", () => {
  assert(INDEX_SRC.includes("tryClaimExpireOffersLease"));
  assert(INDEX_SRC.includes("releaseExpireOffersLease"));
  assert(INDEX_SRC.includes("createExpireOffersBudget"));
  assert(INDEX_SRC.includes("shouldSkipExpireOffersUnit"));
  assert(INDEX_SRC.includes("assertExpireOffersLeaseOwner"));
});

Deno.test("expire-offers migration lock: creates active partial indexes without deleting historical offers", () => {
  assert(MIGRATION_SRC.includes("idx_ride_offers_active_waiting_customer"));
  assert(MIGRATION_SRC.includes("idx_ride_offers_active_driver_respond_by"));
  assert(MIGRATION_SRC.includes("idx_ride_offers_active_grace_window_expires_at"));
  assert(
    MIGRATION_SRC.includes("WHERE status IN ('pending', 'countered')"),
    "Partial indexes must scope to active pending/countered offers",
  );
  assert(
    !/\bDELETE\s+FROM\b/i.test(MIGRATION_SRC),
    "Migration must NEVER delete historical ride_offers records",
  );
});

Deno.test("rebroadcast runner: runs policy gate and trip context lookup concurrently and skips denied trips fail-closed", async () => {
  const started: string[] = [];
  let invokeCalls = 0;

  const results = await runExpireOffersRebroadcastBatch({
    supabase: {} as never,
    supabaseUrl: "https://example.supabase.co",
    serviceRoleKey: "service-role",
    invocations: [
      { tripId: "trip-denied", body: { trip_id: "trip-denied", trigger_reason: "offer_expired" } },
      { tripId: "trip-allowed", body: { trip_id: "trip-allowed", trigger_reason: "offer_expired" } },
    ],
    assertRebroadcastAllowed: async (_sb, tripId) => {
      started.push(`allow:${tripId}`);
      return tripId === "trip-allowed";
    },
    loadDispatchTripContext: async (_sb, tripId) => {
      started.push(`ctx:${tripId}`);
      return {
        pickup_lat: 52.04,
        pickup_lng: -0.75,
        vehicle_type_id: "veh-1",
        service_area_id: "sa-1",
      };
    },
    invokeAutoDispatch: async () => {
      invokeCalls += 1;
      return {
        ok: true,
        httpStatus: 200,
        outcome: "dispatched",
        data: { offers_sent: 3 },
      };
    },
  });

  assertEquals(invokeCalls, 1);
  assertEquals(results.length, 1);
  assertEquals(results[0].trip_id, "trip-allowed");
  assertEquals(results[0].success, true);
  assert(started.includes("allow:trip-allowed"));
  assert(started.includes("ctx:trip-allowed"));
});
