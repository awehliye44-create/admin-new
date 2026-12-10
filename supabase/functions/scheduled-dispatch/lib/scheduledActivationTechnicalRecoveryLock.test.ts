/**
 * P0 Scheduled Ride Activation Integrity & Bounded Technical Recovery Lock Suite.
 *
 * Covers:
 *  1. Normal scheduled activation (atomic RPC, 45s countdown, single push, exact nonce).
 *  2. Database type mismatch regression (migration drops text overload, declares uuid p_ack_nonce,
 *     and runtime 42804 error retains confirmed driver instead of rebroadcasting).
 *  3. Transient RPC failure & automatic recovery without driver intervention.
 *  4. Database timeout (returned error & thrown exception) retains confirmed driver.
 *  5. Concurrent activation attempts & duplicate cron invocations (idempotent `already_armed`).
 *  6. Driver foreground, background, and locked-phone / stale-presence states.
 *  7. Realtime interruption & MK-261205-003 presentation-miss / extension protections.
 *  8. Genuine driver cancellation & genuine presented countdown expiry.
 *  9. Driver eligibility failure (hard ineligible vs soft presence).
 * 10. Payment coverage failure (payment gate blocks arming & invokes blocked resolver).
 * 11. Bounded recovery exhaustion → authoritative rescue with non-driver-fault classification,
 *     explicit `excludeDriverId: null` preservation, and zero driver penalty.
 * 12. No premature assignment removal or rebroadcast on recoverable technical failures.
 */

import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildExclusiveFailureConversionPatch,
  decideTechnicalActivationFailureAction,
  isNonDriverFaultExclusiveRescueReason,
  resolveExclusiveActivationTimeoutDisposition,
  SCHEDULED_ACTIVATION_EXCLUSIVE_REASON,
  SCHEDULED_ACTIVATION_PICKUP_RESCUE_CUTOFF_MS,
  SCHEDULED_ACTIVATION_TECHNICAL_RECOVERY_WINDOW_MS,
  shouldHardExcludeOnExclusiveRescue,
  wasExclusiveActivationPresented,
} from "../../_shared/scheduledActivationExclusiveSSOT.ts";
import {
  computeDepartureAckDeadlineMs,
  isSoftPresenceIneligibilityForDepartureAck,
} from "../../_shared/scheduledDepartureAckSSOT.ts";
import {
  decideConfirmedScheduledActivation,
  SCHEDULED_JIT_ACTIVATION_DEFAULTS,
} from "../../_shared/scheduledJitActivationSSOT.ts";
import { runConfirmedJitActivationPass, type JitPassTrip } from "./runConfirmedJitActivationPass.ts";

const TRIP_ID = "11111111-1111-4111-8111-111111111111";
const DRIVER_ID = "22222222-2222-4222-8222-222222222222";
const PASSENGER_ID = "33333333-3333-4333-8333-333333333333";
const SERVICE_AREA_ID = "44444444-4444-4444-8444-444444444444";
const OFFER_ID = "55555555-5555-4555-8555-555555555555";

type MockScenario = {
  rpcHandlers?: Record<
    string,
    (params: Record<string, unknown>, callCount: number) =>
      | { data: unknown; error: { code?: string; message?: string } | null }
      | Promise<{ data: unknown; error: { code?: string; message?: string } | null }>
  >;
  driverRow?: Record<string, unknown>;
  driverLocationRow?: Record<string, unknown> | null;
  activeTripsForDriver?: Record<string, unknown>[];
  paymentGateTripRow?: Record<string, unknown>;
  fallbackOfferInsertError?: { code?: string; message?: string } | null;
  documentsApproved?: boolean;
};

function makeTrip(overrides: Partial<JitPassTrip> = {}): JitPassTrip {
  const pickupIso = "2026-12-10T14:30:00.000Z";
  return {
    id: TRIP_ID,
    scheduled_at: pickupIso,
    pickup_latitude: 52.0406,
    pickup_longitude: -0.7594,
    pickup_address: "Milton Keynes Central Station",
    dropoff_address: "Luton Airport",
    confirmed_driver_id: DRIVER_ID,
    driver_id: null,
    passenger_id: PASSENGER_ID,
    status: "searching",
    scheduled_status: "scheduled_committed",
    estimated_fare: 45,
    fare: 45,
    estimated_total_pence: 4500,
    gross_fare_pence: 4500,
    driver_net_pence: 3600,
    offered_driver_net_pence: 3600,
    airport_charge_pence: 0,
    currency_code: "GBP",
    service_area_id: SERVICE_AREA_ID,
    trip_number: "MK-261210-001",
    broadcast_enabled: true,
    scheduled_hold_reason: null,
    scheduled_jit_activate_at: "2026-12-10T14:18:00.000Z",
    scheduled_jit_basis_scheduled_at: pickupIso,
    payment_method: "cash",
    payment_status: "pending",
    ...overrides,
  };
}

function makeMockSupabase(scenario: MockScenario = {}) {
  const rpcCalls: Array<{ fn: string; params: Record<string, unknown> }> = [];
  const rpcCounts = new Map<string, number>();
  const opsAlerts: Record<string, unknown>[] = [];
  const tripUpdates: Record<string, unknown>[] = [];
  const offerInserts: Record<string, unknown>[] = [];

  const driverRow = {
    id: DRIVER_ID,
    status: "active",
    driver_status: "active",
    is_online: true,
    driver_online_intent: true,
    is_available: true,
    is_suspended: false,
    onboarding_complete: true,
    approval_status: "approved",
    documents_approved: true,
    client_capabilities: ["scheduled_departure_ack_v2"],
    capabilities_updated_at: "2026-12-10T14:18:00.000Z",
    vehicle_category_id: "cat-1",
    service_area_id: SERVICE_AREA_ID,
    current_trip_id: null,
    current_lat: 52.041,
    current_lng: -0.76,
    last_gps_sample_at: "2026-12-10T14:18:00.000Z",
    last_location_lat: 52.041,
    last_location_lng: -0.76,
    last_location_updated_at: "2026-12-10T14:18:00.000Z",
    last_seen_at: "2026-12-10T14:18:00.000Z",
    speed: 0,
    wallet_balance_pence: 1000,
    ...scenario.driverRow,
  };

  const driverLocationRow = scenario.driverLocationRow === undefined
    ? {
      driver_id: DRIVER_ID,
      latitude: 52.041,
      longitude: -0.76,
      updated_at: "2026-12-10T14:18:00.000Z",
      is_online: true,
      is_available: true,
    }
    : scenario.driverLocationRow;

  const paymentTripRow = {
    id: TRIP_ID,
    payment_method: "cash",
    payment_status: "pending",
    payment_state: null,
    revolut_order_id: null,
    authorised_amount_pence: null,
    estimated_total_pence: 4500,
    gross_fare_pence: 4500,
    status: "searching",
    scheduled_status: "scheduled_committed",
    confirmed_driver_id: DRIVER_ID,
    excluded_driver_ids: [],
    service_area_id: SERVICE_AREA_ID,
    vehicle_category_id: "cat-1",
    airport_pricing_required: false,
    airport_pricing_status: null,
    broadcast_enabled: true,
    ...scenario.paymentGateTripRow,
  };

  const makeQueryBuilder = (table: string) => {
    let mode: "select" | "update" | "insert" | "upsert" = "select";
    let payload: Record<string, unknown> | null = null;
    const filters: Array<{ col: string; op: string; val: unknown }> = [];

    const execute = async () => {
      if (table === "ops_alerts") {
        if (mode === "upsert" || mode === "insert") {
          if (payload) opsAlerts.push(payload);
          return { data: [{ id: "alert-1" }], error: null };
        }
        return { data: [], error: null };
      }

      if (table === "ride_offers") {
        if (mode === "insert") {
          if (payload) offerInserts.push(payload);
          if (scenario.fallbackOfferInsertError) {
            return { data: null, error: scenario.fallbackOfferInsertError };
          }
          return {
            data: [{ id: OFFER_ID, created_at: "2026-12-10T14:18:10.000Z" }],
            error: null,
          };
        }
        if (mode === "update") {
          return { data: [{ id: OFFER_ID }], error: null };
        }
        return { data: [], error: null };
      }

      if (table === "trips") {
        if (mode === "update") {
          if (payload) tripUpdates.push(payload);
          return { data: [{ id: TRIP_ID }], error: null };
        }
        // Active trips for confirmed driver query vs single trip lookup
        const hasDriverEq = filters.some((f) => f.col === "driver_id");
        if (hasDriverEq) {
          return { data: scenario.activeTripsForDriver ?? [], error: null };
        }
        return { data: [paymentTripRow], error: null };
      }

      if (table === "drivers") {
        return { data: [driverRow], error: null };
      }

      if (table === "driver_locations") {
        return { data: driverLocationRow ? [driverLocationRow] : [], error: null };
      }

      if (table === "driver_presence") {
        return {
          data: driverLocationRow
            ? [{
              driver_id: DRIVER_ID,
              status: "online",
              lat: driverLocationRow.latitude ?? 52.041,
              lng: driverLocationRow.longitude ?? -0.76,
              last_heartbeat_at: driverLocationRow.updated_at ?? "2026-12-10T14:18:00.000Z",
              last_gps_sample_at: driverLocationRow.updated_at ?? "2026-12-10T14:18:00.000Z",
              speed: 0,
              socket_connected: true,
              app_state: "active",
              push_token: "fcm-token-1",
              client_capabilities: ["scheduled_departure_ack_v2"],
              capabilities_updated_at: "2026-12-10T14:18:00.000Z",
              is_online: true,
              is_available: true,
              last_seen_at: driverLocationRow.updated_at,
            }]
            : [],
          error: null,
        };
      }

      if (table === "driver_documents") {
        return { data: [], error: null };
      }

      if (table === "driver_wallets" || table === "wallets") {
        return { data: [{ driver_id: DRIVER_ID, balance_pence: 1000, balance: 10 }], error: null };
      }

      if (table === "driver_vehicle_categories") {
        return { data: [{ driver_id: DRIVER_ID, vehicle_category_id: "cat-1" }], error: null };
      }

      if (table === "driver_service_areas") {
        return { data: [{ driver_id: DRIVER_ID, service_area_id: SERVICE_AREA_ID }], error: null };
      }

      if (table === "driver_active_devices") {
        return {
          data: [{
            driver_id: DRIVER_ID,
            device_id: "dev-1",
            client_capabilities: [
              SCHEDULED_JIT_ACTIVATION_DEFAULTS.departureAckCapabilityKey,
              "scheduled_departure_ack_v1",
              "scheduled_departure_ack_v2",
            ],
            app_version: "9.9.9",
          }],
          error: null,
        };
      }

      if (table === "push_tokens") {
        return { data: [{ id: "tok-1" }], count: 1, error: null };
      }

      if (table === "global_dispatch_settings") {
        return { data: [{ singleton: true, presence_max_age_seconds: 60, max_dispatch_rounds: 3 }], error: null };
      }

      if (table === "app_settings" || table === "dispatch_settings") {
        return { data: [], error: null };
      }

      return { data: [], error: null };
    };

    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: (col: string, val: unknown) => {
        filters.push({ col, op: "eq", val });
        return builder;
      },
      neq: (col: string, val: unknown) => {
        filters.push({ col, op: "neq", val });
        return builder;
      },
      in: (col: string, val: unknown) => {
        filters.push({ col, op: "in", val });
        return builder;
      },
      is: (col: string, val: unknown) => {
        filters.push({ col, op: "is", val });
        return builder;
      },
      not: (col: string, op: string, val: unknown) => {
        filters.push({ col, op: `not:${op}`, val });
        return builder;
      },
      gt: () => builder,
      gte: () => builder,
      lt: () => builder,
      lte: () => builder,
      order: () => builder,
      limit: () => builder,
      update: (p: Record<string, unknown>) => {
        mode = "update";
        payload = p;
        return builder;
      },
      insert: (p: Record<string, unknown>) => {
        mode = "insert";
        payload = p;
        return builder;
      },
      upsert: (p: Record<string, unknown>) => {
        mode = "upsert";
        payload = p;
        return builder;
      },
      maybeSingle: async () => {
        const res = await execute();
        const arr = Array.isArray(res.data) ? res.data : [];
        return { data: arr[0] ?? null, error: res.error };
      },
      single: async () => {
        const res = await execute();
        const arr = Array.isArray(res.data) ? res.data : [];
        return { data: arr[0] ?? null, error: res.error };
      },
      then: (resolve: (v: unknown) => unknown, reject?: (e: unknown) => unknown) =>
        execute().then(resolve, reject),
    };
    return builder;
  };

  const supabase = {
    from: (table: string) => makeQueryBuilder(table),
    rpc: async (fn: string, params: Record<string, unknown> = {}) => {
      const nextCount = (rpcCounts.get(fn) ?? 0) + 1;
      rpcCounts.set(fn, nextCount);
      rpcCalls.push({ fn, params });
      if (scenario.rpcHandlers?.[fn]) {
        return await scenario.rpcHandlers[fn](params, nextCount);
      }
      if (fn === "assert_payment_gate") {
        if (scenario.paymentGateTripRow?.payment_state === "unpaid") {
          return {
            data: null,
            error: {
              code: "P0001",
              message: "PAYMENT_GATE_NOT_SATISFIED: card payment not authorised",
            },
          };
        }
        return { data: null, error: null };
      }
      if (fn === "driver_passes_commission_wallet_dispatch_gate") {
        return { data: true, error: null };
      }
      if (fn === "driver_vehicle_category_reject_reason") {
        return { data: null, error: null };
      }
      if (fn === "assert_driver_scheduled_journey_compliance") {
        const approved = scenario.documentsApproved !== false;
        return {
          data: {
            allowed: approved,
            code: approved ? "OK" : "DOCUMENTS_NOT_APPROVED",
          },
          error: null,
        };
      }
      if (fn === "check_driver_documents_approved" || fn === "get_driver_document_eligibility") {
        const approved = scenario.documentsApproved !== false;
        return {
          data: fn === "get_driver_document_eligibility"
            ? { eligible: approved, missing_count: approved ? 0 : 1 }
            : approved,
          error: null,
        };
      }
      if (fn === "compute_driver_net_preview_from_gross") {
        return { data: 3600, error: null };
      }
      if (fn === "arm_scheduled_exclusive_activation") {
        return {
          data: {
            armed: true,
            offer_id: OFFER_ID,
            ack_nonce: params.p_ack_nonce,
            created_at: "2026-12-10T14:18:10.000Z",
            offered_at: "2026-12-10T14:18:10.000Z",
            expires_at: "2026-12-10T14:18:55.000Z",
            countdown_seconds: 45,
          },
          error: null,
        };
      }
      return { data: null, error: null };
    },
  };

  return { supabase, rpcCalls, opsAlerts, tripUpdates, offerInserts };
}

function makePassArgs(opts: {
  supabase: unknown;
  trip?: JitPassTrip;
  nowIso?: string;
}) {
  const nowIso = opts.nowIso ?? "2026-12-10T14:18:10.000Z";
  const now = new Date(nowIso);
  const rebroadcastCalls: Array<{
    trip: JitPassTrip;
    reason: string;
    excludeDriverId: string | null;
    offerPresented?: boolean;
  }> = [];
  const snapshots: Array<{ action: string; stage: string; metadata?: Record<string, unknown> }> = [];

  return {
    rebroadcastCalls,
    snapshots,
    args: {
      supabase: opts.supabase as never,
      trips: [opts.trip ?? makeTrip()],
      now,
      nowMs: now.getTime(),
      activationConfig: {
        longTripThresholdMinutes: 60,
        localActivationMinutesBeforePickup: 11,
        longActivationMinutesBeforePickup: 30,
        urgentFallbackMinutesBeforePickup: 5,
      },
      jitConfig: {
        ...SCHEDULED_JIT_ACTIVATION_DEFAULTS,
        departureAckEnabled: true,
        departureAckSeconds: 45,
      },
      presenceMaxAgeSeconds: 60,
      lockedDriverResponseMinutes: 3,
      maxFindDriverMinutes: 6,
      supabaseUrl: "https://example.supabase.co",
      supabaseServiceKey: "service-role-key-test",
      releaseAndRebroadcast: async (call: {
        trip: JitPassTrip;
        reason: string;
        excludeDriverId: string | null;
        offerPresented?: boolean;
      }) => {
        rebroadcastCalls.push(call);
      },
      logSnapshot: async (s: {
        action: string;
        stage: string;
        metadata?: Record<string, unknown>;
      }) => {
        snapshots.push(s);
      },
    },
  };
}

// ─── 1. Migration & Source Lock Tests ────────────────────────────────────────

Deno.test("P0-LOCK-01: forward migration fixes arm_scheduled_exclusive_activation uuid nonce, drops text overload, enforces idempotency", async () => {
  const sql = await Deno.readTextFile(
    new URL(
      "../../../migrations/20270310198000_fix_arm_scheduled_exclusive_activation_uuid_and_idempotency.sql",
      import.meta.url,
    ),
  );
  assert(
    sql.includes("DROP FUNCTION IF EXISTS public.arm_scheduled_exclusive_activation") &&
      sql.includes("text"),
    "migration must drop legacy (..., text) overload to prevent PGRST203 ambiguity",
  );
  assert(
    sql.includes("p_ack_nonce uuid DEFAULT NULL"),
    "migration must declare p_ack_nonce as uuid matching public.trips.scheduled_ack_nonce",
  );
  assert(
    sql.includes("v_ack_nonce uuid;") &&
      sql.includes("scheduled_ack_nonce = v_ack_nonce"),
    "migration must assign uuid variable to uuid column trips.scheduled_ack_nonce",
  );
  assert(
    sql.includes("confirmed_driver_mismatch") &&
      sql.includes("already_armed"),
    "migration must enforce confirmed_driver_id ownership and idempotent already_armed guard under FOR UPDATE",
  );
  assert(
    sql.includes("'{ack_deadline_at}'") && sql.includes("'{ack_nonce}'"),
    "migration must keep offer_snapshot.ack_deadline_at and ack_nonce synchronized with authoritative DB clock/nonce",
  );
  assert(
    sql.includes("REVOKE ALL ON FUNCTION public.arm_scheduled_exclusive_activation") &&
      sql.includes("TO service_role;"),
    "migration must restrict execution to service_role",
  );

  // Part 2 migration must align every UPDATE public.trips column 1:1 with production schema
  const sqlPart2 = await Deno.readTextFile(
    new URL(
      "../../../migrations/20270310199000_fix_arm_scheduled_exclusive_activation_trip_columns.sql",
      import.meta.url,
    ),
  );
  assert(
    sqlPart2.includes("scheduled_ack_armed_at = v_now") &&
      sqlPart2.includes("scheduled_ack_acknowledged_at = NULL") &&
      sqlPart2.includes("scheduled_ack_nonce = v_ack_nonce"),
    "part 2 migration must stamp authoritative trips columns matching buildDepartureAckArmPatch",
  );
  // Ensure the SQL body (excluding comments) never writes to non-existent columns
  const bodyOnly = sqlPart2
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
  assert(
    !bodyOnly.includes("scheduled_activation_started_at") &&
      !bodyOnly.includes("scheduled_ack_started_at"),
    "SQL body must NEVER reference non-existent trips columns scheduled_activation_started_at or scheduled_ack_started_at",
  );
});

Deno.test("P0-LOCK-02: releaseAndRebroadcast & rescueExclusiveActivationToNearby preserve explicit excludeDriverId: null", async () => {
  const indexSrc = await Deno.readTextFile(
    new URL("../index.ts", import.meta.url),
  );
  const rescueSrc = await Deno.readTextFile(
    new URL("../../_shared/scheduledActivationExclusiveRescue.ts", import.meta.url),
  );
  assert(
    indexSrc.includes("args.excludeDriverId === undefined"),
    "scheduled-dispatch releaseAndRebroadcast must NOT coerce explicit null via ??",
  );
  assert(
    rescueSrc.includes("args.excludeDriverId === undefined"),
    "rescueExclusiveActivationToNearby must NOT coerce explicit null via ??",
  );
});

// ─── 2. Bounded Technical Recovery SSOT Unit Tests ───────────────────────────

Deno.test("P0-SSOT-01: decideTechnicalActivationFailureAction retains driver within bounded window and rescues as non-driver fault once exhausted", () => {
  const pickupMs = Date.parse("2026-12-10T14:30:00.000Z");
  const deadlineMs = Date.parse("2026-12-10T14:18:00.000Z");

  // 10s overdue, 11m50s before pickup → MUST retain confirmed driver & retry
  const d1 = decideTechnicalActivationFailureAction({
    nowMs: deadlineMs + 10_000,
    deadlineMs,
    scheduledAtMs: pickupMs,
    technicalReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.insertBlockedBypass,
  });
  assertEquals(d1.action, "defer_retry_preserve_driver");
  assertEquals(d1.excludeDriver, false);

  // Just under 3m overdue (179s), 9m before pickup → still retain & retry
  const d2 = decideTechnicalActivationFailureAction({
    nowMs: deadlineMs + SCHEDULED_ACTIVATION_TECHNICAL_RECOVERY_WINDOW_MS - 1_000,
    deadlineMs,
    scheduledAtMs: pickupMs,
    technicalReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.insertBlockedBypass,
  });
  assertEquals(d2.action, "defer_retry_preserve_driver");

  // Exactly 3m overdue (180s) → bounded window exhausted → non-driver-fault rescue
  const d3 = decideTechnicalActivationFailureAction({
    nowMs: deadlineMs + SCHEDULED_ACTIVATION_TECHNICAL_RECOVERY_WINDOW_MS,
    deadlineMs,
    scheduledAtMs: pickupMs,
    technicalReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.insertBlockedBypass,
  });
  assertEquals(d3.action, "exhausted_rescue_non_driver_fault");
  assertEquals(d3.excludeDriver, false);
  if (d3.action === "exhausted_rescue_non_driver_fault") {
    assertEquals(d3.offerPresented, false);
  }

  // Only 30s overdue, BUT within 3m pickup rescue cutoff → rescue before customer stranded
  const lateDeadlineMs = pickupMs - SCHEDULED_ACTIVATION_PICKUP_RESCUE_CUTOFF_MS - 10_000;
  const d4 = decideTechnicalActivationFailureAction({
    nowMs: pickupMs - SCHEDULED_ACTIVATION_PICKUP_RESCUE_CUTOFF_MS + 1_000,
    deadlineMs: lateDeadlineMs,
    scheduledAtMs: pickupMs,
    technicalReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.netUnavailableBypass,
  });
  assertEquals(d4.action, "exhausted_rescue_non_driver_fault");
  assertEquals(d4.excludeDriver, false);
});

// ─── 3. End-to-End Execution Tests Against runConfirmedJitActivationPass ─────

Deno.test("P0-EXEC-01: normal scheduled activation arms confirmed driver via atomic RPC with UUID nonce and 45s countdown", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  try {
    const mock = makeMockSupabase();
    const { args, rebroadcastCalls } = makePassArgs({ supabase: mock.supabase });
    const res = await runConfirmedJitActivationPass(args);

    assertEquals(res.armed, 1);
    assertEquals(res.rescued, 0);
    assertEquals(rebroadcastCalls.length, 0);

    const armCall = mock.rpcCalls.find((c) => c.fn === "arm_scheduled_exclusive_activation");
    assert(armCall, "expected atomic arm_scheduled_exclusive_activation RPC call");
    assertEquals(armCall.params.p_trip_id, TRIP_ID);
    assertEquals(armCall.params.p_driver_id, DRIVER_ID);
    assertEquals(armCall.params.p_countdown_seconds, 45);
    assertEquals(armCall.params.p_departure_ack, true);
    assert(
      typeof armCall.params.p_ack_nonce === "string" &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
          armCall.params.p_ack_nonce,
        ),
      "p_ack_nonce must be a valid UUID string",
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("P0-EXEC-02: database type mismatch (42804) retains confirmed driver and NEVER prematurely rebroadcasts", async () => {
  const mock = makeMockSupabase({
    rpcHandlers: {
      arm_scheduled_exclusive_activation: () => ({
        data: null,
        error: {
          code: "42804",
          message: 'column "scheduled_ack_nonce" is of type uuid but expression is of type text',
        },
      }),
    },
  });
  const { args, rebroadcastCalls, snapshots } = makePassArgs({
    supabase: mock.supabase,
    nowIso: "2026-12-10T14:18:10.000Z", // 10s past deadline, 11m50s before pickup
  });

  const res = await runConfirmedJitActivationPass(args);

  assertEquals(res.armed, 0);
  assertEquals(res.rescued, 0);
  assertEquals(rebroadcastCalls.length, 0, "42804 MUST NOT trigger releaseAndRebroadcast");
  assertEquals(mock.offerInserts.length, 0, "42804 MUST NOT fall back to duplicate insert");
  assert(
    snapshots.some((s) => s.action === "activation_technical_retry_deferred"),
    "must record technical retry deferral telemetry",
  );
  assert(
    mock.opsAlerts.some((a) => String(a.fingerprint).includes(TRIP_ID)),
    "must raise deduplicated ops alert for engineering visibility",
  );
});

Deno.test("P0-EXEC-03: transient RPC failure & automatic recovery without driver intervention on next cron tick", async () => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ ok: true }), { status: 200 });
  try {
    const mock = makeMockSupabase({
      rpcHandlers: {
        arm_scheduled_exclusive_activation: (params, callCount) => {
          if (callCount === 1) {
            return {
              data: null,
              error: { code: "08006", message: "connection failure during RPC" },
            };
          }
          return {
            data: {
              armed: true,
              offer_id: OFFER_ID,
              ack_nonce: params.p_ack_nonce,
              created_at: "2026-12-10T14:18:20.000Z",
              offered_at: "2026-12-10T14:18:20.000Z",
              expires_at: "2026-12-10T14:19:05.000Z",
              countdown_seconds: 45,
            },
            error: null,
          };
        },
      },
    });

    // Tick 1: transient RPC failure → driver retained, zero rebroadcast
    const tick1 = makePassArgs({
      supabase: mock.supabase,
      nowIso: "2026-12-10T14:18:10.000Z",
    });
    const res1 = await runConfirmedJitActivationPass(tick1.args);
    assertEquals(res1.armed, 0);
    assertEquals(res1.rescued, 0);
    assertEquals(tick1.rebroadcastCalls.length, 0);

    // Tick 2 (10s later): automatic recovery without driver intervention
    const tick2 = makePassArgs({
      supabase: mock.supabase,
      nowIso: "2026-12-10T14:18:20.000Z",
    });
    const res2 = await runConfirmedJitActivationPass(tick2.args);
    assertEquals(res2.armed, 1);
    assertEquals(res2.rescued, 0);
    assertEquals(tick2.rebroadcastCalls.length, 0);
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("P0-EXEC-04: database timeout (both PostgREST 57014 and thrown fetch timeout) retains confirmed driver", async () => {
  // Case A: PostgREST 57014 statement timeout
  const mockA = makeMockSupabase({
    rpcHandlers: {
      arm_scheduled_exclusive_activation: () => ({
        data: null,
        error: { code: "57014", message: "canceling statement due to statement timeout" },
      }),
    },
  });
  const passA = makePassArgs({ supabase: mockA.supabase });
  const resA = await runConfirmedJitActivationPass(passA.args);
  assertEquals(resA.armed, 0);
  assertEquals(resA.rescued, 0);
  assertEquals(passA.rebroadcastCalls.length, 0);

  // Case B: thrown network/timeout exception from RPC client
  const mockB = makeMockSupabase({
    rpcHandlers: {
      arm_scheduled_exclusive_activation: () => {
        throw new Error("AbortError: request timed out after 10000ms");
      },
    },
  });
  const passB = makePassArgs({ supabase: mockB.supabase });
  const resB = await runConfirmedJitActivationPass(passB.args);
  assertEquals(resB.armed, 0);
  assertEquals(resB.rescued, 0);
  assertEquals(passB.rebroadcastCalls.length, 0);

  // Case C: transient net preview RPC timeout when trip has no pre-stamped net
  const mockC = makeMockSupabase({
    rpcHandlers: {
      compute_driver_net_preview_from_gross: () => {
        throw new Error("ETIMEDOUT");
      },
    },
  });
  const tripWithoutStampedNet = makeTrip({
    driver_net_pence: null,
    offered_driver_net_pence: null,
  });
  const passC = makePassArgs({ supabase: mockC.supabase, trip: tripWithoutStampedNet });
  const resC = await runConfirmedJitActivationPass(passC.args);
  assertEquals(resC.armed, 0);
  assertEquals(resC.rescued, 0);
  assertEquals(passC.rebroadcastCalls.length, 0);
});

Deno.test("P0-EXEC-05: concurrent activation attempts & duplicate cron invocations return already_armed without duplicate offers or pushes", async () => {
  let fetchCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    fetchCount++;
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  };
  try {
    const mock = makeMockSupabase({
      rpcHandlers: {
        arm_scheduled_exclusive_activation: (params, callCount) => {
          if (callCount === 1) {
            return {
              data: {
                armed: true,
                offer_id: OFFER_ID,
                ack_nonce: params.p_ack_nonce,
                created_at: "2026-12-10T14:18:10.000Z",
                offered_at: "2026-12-10T14:18:10.000Z",
                expires_at: "2026-12-10T14:18:55.000Z",
                countdown_seconds: 45,
              },
              error: null,
            };
          }
          // Concurrent / duplicate invocation hits FOR UPDATE idempotent guard
          return {
            data: {
              armed: false,
              reason: "already_armed",
              offer_id: OFFER_ID,
              expires_at: "2026-12-10T14:18:55.000Z",
            },
            error: null,
          };
        },
      },
    });

    const pass1 = makePassArgs({ supabase: mock.supabase });
    const pass2 = makePassArgs({ supabase: mock.supabase });

    const [res1, res2] = await Promise.all([
      runConfirmedJitActivationPass(pass1.args),
      runConfirmedJitActivationPass(pass2.args),
    ]);

    assertEquals(res1.armed + res2.armed, 1, "only one invocation may arm");
    assertEquals(res1.rescued + res2.rescued, 0, "neither invocation may rescue");
    assertEquals(pass1.rebroadcastCalls.length + pass2.rebroadcastCalls.length, 0);
    assertEquals(
      mock.opsAlerts.filter((a) => String(a.fingerprint).includes("cas_failed")).length,
      0,
      "idempotent already_armed must not emit spurious critical CAS failure alert",
    );
    // At most one push fanout from the single winning arm
    assert(fetchCount <= 1, `expected at most 1 push fetch for single arm, got ${fetchCount}`);
  } finally {
    globalThis.fetch = origFetch;
  }
});

Deno.test("P0-EXEC-06: bounded technical recovery exhaustion rescues trip cleanly as non-driver fault without excluding confirmed driver", async () => {
  const mock = makeMockSupabase({
    rpcHandlers: {
      arm_scheduled_exclusive_activation: () => ({
        data: null,
        error: { code: "57P03", message: "cannot connect now" },
      }),
    },
  });

  // 3m05s past JIT deadline (exceeds 180s recovery window)
  const { args, rebroadcastCalls } = makePassArgs({
    supabase: mock.supabase,
    nowIso: "2026-12-10T14:21:05.000Z",
  });

  const res = await runConfirmedJitActivationPass(args);

  assertEquals(res.armed, 0);
  assertEquals(res.rescued, 1);
  assertEquals(rebroadcastCalls.length, 1);
  assertEquals(rebroadcastCalls[0].excludeDriverId, null, "MUST NOT exclude confirmed driver");
  assertEquals(rebroadcastCalls[0].offerPresented, false, "MUST mark offerPresented: false");
  assertEquals(
    isNonDriverFaultExclusiveRescueReason(rebroadcastCalls[0].reason),
    true,
  );
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({
      reason: rebroadcastCalls[0].reason,
      offerPresented: false,
    }),
    false,
  );

  // Conversion patch MUST NOT add confirmed driver to excluded_driver_ids
  const patch = buildExclusiveFailureConversionPatch({
    nowIso: "2026-12-10T14:21:05.000Z",
    searchingExpiresAtIso: "2026-12-10T14:27:05.000Z",
    excludeDriverId: null,
    existingExcludedDriverIds: [],
  });
  assertEquals(patch.excluded_driver_ids, []);
});

Deno.test("P0-EXEC-07: foreground, background, and locked-phone / stale-presence states still arm confirmed driver (never premature strip)", () => {
  const pickupMs = Date.parse("2026-12-10T14:30:00.000Z");
  const deadlineMs = Date.parse("2026-12-10T14:18:00.000Z");

  for (const availabilityClass of ["available", "offline", "stale_location"] as const) {
    const decision = decideConfirmedScheduledActivation({
      nowMs: deadlineMs + 5_000,
      scheduledAtMs: pickupMs,
      jitDeadlineMs: deadlineMs,
      fixedFallbackDue: true,
      fixedFallbackActivationAtMs: pickupMs - 11 * 60_000,
      fixedFallbackKind: "local",
      intentionallyHeld: false,
      holdReason: null,
      activeJourneyThreatensCommitment: false,
      deferForCompatibleActiveJourney: false,
      availabilityClass,
      executionMode: "departure_ack",
      departureAckCountdownSeconds: 45,
    });
    assertEquals(
      decision.action,
      "arm_ack",
      `availabilityClass=${availabilityClass} must arm_ack so locked/background/reconnecting driver receives wake + 45s countdown`,
    );
  }

  // Soft presence reasons are never treated as hard ineligibility for departure ack
  for (const softReason of ["driver_offline", "online_intent_false", "presence_not_online", "stale_heartbeat"]) {
    assert(
      isSoftPresenceIneligibilityForDepartureAck(softReason),
      `soft presence ${softReason} must not be hard-ineligible`,
    );
  }
});

Deno.test("P0-EXEC-08: MK-261205-003 protections, Realtime interruption, genuine cancel, and genuine expiry remain intact", () => {
  // 1) Realtime interruption / unpresented offer → non-driver-fault activation_presentation_miss
  assertEquals(wasExclusiveActivationPresented({ ack_at: null, delivered_at: null }), false);
  const unpresented = resolveExclusiveActivationTimeoutDisposition({ offerPresented: false });
  assertEquals(unpresented.reason, SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.activationPresentationMiss);
  assertEquals(unpresented.excludeDriver, false);
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({ reason: unpresented.reason, offerPresented: false }),
    false,
  );

  // 2) Genuine presented countdown expiry → hard-excludes driver
  assertEquals(
    wasExclusiveActivationPresented({ ack_at: "2026-12-10T14:18:12.000Z", delivered_at: null }),
    true,
  );
  const presented = resolveExclusiveActivationTimeoutDisposition({ offerPresented: true });
  assertEquals(presented.reason, SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.acknowledgementTimeout);
  assertEquals(presented.excludeDriver, true);
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({ reason: presented.reason, offerPresented: true }),
    true,
  );

  // 3) Genuine driver cancellation → hard-excludes driver
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({
      reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.departureAckCancelled,
      offerPresented: true,
    }),
    true,
  );

  // 4) Hard driver eligibility failure → hard-excludes driver
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({
      reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.ineligibleBypass,
      offerPresented: false,
    }),
    true,
  );

  // 5) Full 45s countdown invariant
  const baseMs = Date.parse("2026-12-10T14:18:00.000Z");
  assertEquals(computeDepartureAckDeadlineMs({ nowMs: baseMs, countdownSeconds: 45 }) - baseMs, 45_000);
});

Deno.test("P0-EXEC-09: hard driver eligibility failure rescues via ineligibleBypass with confirmed driver excluded", async () => {
  const mock = makeMockSupabase({
    driverRow: {
      driver_status: "suspended",
      approval_status: "suspended",
      documents_approved: false,
    },
    documentsApproved: false,
  });
  const { args, rebroadcastCalls } = makePassArgs({ supabase: mock.supabase });
  const res = await runConfirmedJitActivationPass(args);

  assertEquals(res.armed, 0);
  assertEquals(res.rescued, 1);
  assertEquals(rebroadcastCalls.length, 1);
  assertEquals(
    rebroadcastCalls[0].reason,
    SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.ineligibleBypass,
  );
  assertEquals(rebroadcastCalls[0].excludeDriverId, DRIVER_ID);
});

Deno.test("P0-EXEC-10: payment coverage failure blocks activation and never arms or rebroadcasts unpaid card trip", async () => {
  const mock = makeMockSupabase({
    paymentGateTripRow: {
      payment_method: "card",
      payment_status: "pending",
      payment_state: "unpaid",
      revolut_order_id: null,
      authorised_amount_pence: 0,
      estimated_total_pence: 4500,
    },
  });
  const cardTrip = makeTrip({
    payment_method: "card",
    payment_status: "pending",
  });
  const { args, rebroadcastCalls } = makePassArgs({
    supabase: mock.supabase,
    trip: cardTrip,
  });

  const res = await runConfirmedJitActivationPass(args);

  assertEquals(res.armed, 0, "unpaid card trip MUST NOT arm");
  assertEquals(rebroadcastCalls.length, 0, "payment gate failure MUST NOT rebroadcast unpaid trip");
  const armCalled = mock.rpcCalls.some((c) => c.fn === "arm_scheduled_exclusive_activation");
  assertEquals(armCalled, false, "arm RPC must never be invoked when payment coverage fails");
  assert(
    mock.tripUpdates.some((u) => u.scheduled_status === "payment_gate_blocked"),
    "genuine payment coverage failure must stamp payment_gate_blocked",
  );
});

Deno.test("P0-EXEC-11: transient RPC errors on assert_payment_gate or wallet eligibility retain confirmed driver (never false unpaid or false exclusion)", async () => {
  // Case A: transient timeout on assert_payment_gate
  const mockA = makeMockSupabase({
    rpcHandlers: {
      assert_payment_gate: () => ({
        data: null,
        error: { code: "57014", message: "canceling statement due to statement timeout" },
      }),
    },
  });
  const passA = makePassArgs({ supabase: mockA.supabase });
  const resA = await runConfirmedJitActivationPass(passA.args);
  assertEquals(resA.armed, 0);
  assertEquals(resA.rescued, 0);
  assertEquals(passA.rebroadcastCalls.length, 0);
  assertEquals(
    mockA.tripUpdates.some((u) => u.scheduled_status === "payment_gate_blocked"),
    false,
    "transient payment_gate RPC timeout must NOT falsely mark trip payment_gate_blocked",
  );

  // Case B: transient timeout on driver_passes_commission_wallet_dispatch_gate
  const mockB = makeMockSupabase({
    rpcHandlers: {
      driver_passes_commission_wallet_dispatch_gate: () => ({
        data: null,
        error: { code: "08006", message: "connection failure" },
      }),
    },
  });
  const passB = makePassArgs({ supabase: mockB.supabase });
  const resB = await runConfirmedJitActivationPass(passB.args);
  assertEquals(resB.armed, 0);
  assertEquals(resB.rescued, 0);
  assertEquals(
    passB.rebroadcastCalls.length,
    0,
    "transient wallet eligibility RPC failure must NOT falsely exclude confirmed driver",
  );
});

Deno.test("P0-EXEC-12: already_armed recovers missing push notification after lost HTTP response without duplicating when already delivered", async () => {
  // Case A: RPC committed in Postgres, HTTP response was lost on tick 1; tick 2 sees
  // already_armed and existing pending offer has NO push_sent_at/ack_at → recovers push once.
  const mockMissingPush = makeMockSupabase({
    rpcHandlers: {
      arm_scheduled_exclusive_activation: () => ({
        data: { armed: false, reason: "already_armed", offer_id: OFFER_ID },
        error: null,
      }),
      ride_offer_dispatch_push_delivery: () => ({ data: null, error: null }),
    },
  });
  // Override ride_offers select to return a pending offer with no push dispatch trace
  const origFromA = mockMissingPush.supabase.from;
  mockMissingPush.supabase.from = (table: string) => {
    if (table === "ride_offers") {
      const b = origFromA(table);
      b.maybeSingle = async () => ({
        data: { id: OFFER_ID, status: "pending", ack_at: null, delivered_at: null, delivery_trace: {} },
        error: null,
      });
      return b;
    }
    return origFromA(table);
  };
  const passA = makePassArgs({ supabase: mockMissingPush.supabase });
  const resA = await runConfirmedJitActivationPass(passA.args);
  assertEquals(resA.armed, 0);
  assertEquals(resA.rescued, 0);
  assertEquals(passA.rebroadcastCalls.length, 0);
  assertEquals(
    mockMissingPush.rpcCalls.filter((c) => c.fn === "ride_offer_dispatch_push_delivery").length,
    1,
    "must recover missing push notification when already_armed offer has no push trace",
  );

  // Case B: existing pending offer already has push_sent_at → MUST NOT duplicate push
  const mockAlreadySent = makeMockSupabase({
    rpcHandlers: {
      arm_scheduled_exclusive_activation: () => ({
        data: { armed: false, reason: "already_armed", offer_id: OFFER_ID },
        error: null,
      }),
      ride_offer_dispatch_push_delivery: () => ({ data: null, error: null }),
    },
  });
  const origFromB = mockAlreadySent.supabase.from;
  mockAlreadySent.supabase.from = (table: string) => {
    if (table === "ride_offers") {
      const b = origFromB(table);
      b.maybeSingle = async () => ({
        data: {
          id: OFFER_ID,
          status: "pending",
          ack_at: null,
          delivered_at: null,
          delivery_trace: { push_sent_at: "2026-12-10T14:18:10.500Z" },
        },
        error: null,
      });
      return b;
    }
    return origFromB(table);
  };
  const passB = makePassArgs({ supabase: mockAlreadySent.supabase });
  await runConfirmedJitActivationPass(passB.args);
  assertEquals(
    mockAlreadySent.rpcCalls.filter((c) => c.fn === "ride_offer_dispatch_push_delivery").length,
    0,
    "must NOT duplicate push notification when already_armed offer already dispatched push",
  );
});
