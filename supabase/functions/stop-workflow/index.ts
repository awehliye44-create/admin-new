import { createClient } from "https://esm.sh/@supabase/supabase-js@2.49.1";
import { requireAuthenticatedUser } from "../_shared/edgeAuth.ts";
import {
  OPERATIONAL_CASH_VIOLATION,
  completeTripCashDecision,
  decideStopWorkflowCaller,
  tripVisibleToDriver,
} from "./lib/stopWorkflowSecurity.ts";
import {
  buildAuthoritativeTripStopRows,
  needsTripStopsReconstruction,
} from "./lib/ensureTripStopsFromAuthoritative.ts";
import { getDriverCommissionPct } from "../_shared/commission.ts";
import { recordTripBonusProgressAfterCompletion } from "../_shared/driverTripBonusProgressWriter.ts";
import { resolveTripFare, type TripFareRow } from "../_shared/tripFareSSOT.ts";
import {
  buildSettlementTripRow,
  calculateTripSettlementFromTripRow,
  resolveTripTierPercent,
  tripSettlementDbColumns,
} from "../_shared/tripSettlement.ts";
import {
  securityHeaders,
  jsonHeaders,
  checkRateLimit,
  getClientIP,
  rateLimitResponse,
  handleCORSPreflight,
  successResponse,
  errorResponse as baseErrorResponse,
  isValidUUID,
  isValidAction,
  validationErrorResponse,
} from "../_shared/security.ts";
import {
  buildPickupWaitingSnapshot,
  buildStopWaitingSnapshot,
  loadAdminWaitingConfig,
  resolveFrozenOrLiveWaitingConfig,
  resolveFrozenWaitingConfigOrNull,
  type AdminWaitingConfigSnapshot,
} from "../_shared/waitingAdminConfig.ts";
import {
  closeOpenWaitingSegments,
  computePickupChargeFromCountedSeconds,
  computeStopChargeFromCountedSeconds,
  resolveEffectiveWaitingRadiusMeters,
  resolveTrustedDriverLocation,
  syncWaitingGeofenceClock,
  type TrustedDriverLocation,
} from "../_shared/waitingSegmentClock.ts";
import { eligibleFromMsForPickupTrip } from "../_shared/scheduledPickupWaitingFairnessSSOT.ts";
import {
  logStackedPromotionSkipped,
  handleQueuedTripAfterPaymentFailure,
  tryPromoteStackedTripAfterCompletion,
} from "../_shared/stackedRideLifecycle.ts";
import {
  executeDriverQueuedStackedCancel,
  executeDriverTerminalCancel,
} from "./lib/driverTripCancel.ts";
import {
  mapStopWorkflowActionToLifecycleAction,
  validateTripActionTransition,
  type TripStopRecord,
} from "./lib/tripLifecycle.ts";
import {
  logRequestDuration,
  startRequestTimer,
  withDuration,
  createRequestId,
  createStageClock,
  finishEdgeRequestLog,
} from "../_shared/edgeRequestTiming.ts";
import {
  markEdgeInstanceWarm,
  peekColdStartHint,
} from "../_shared/edgeFunctionTiming.ts";
import {
  classifyPerfOutcome,
  deriveCompleteTripDurations,
  emitCriticalPathPerfLog,
} from "../_shared/criticalPathPerfSSOT.ts";
import { invokeFinalizeTripCapture as invokeFinalizeTripCaptureWithRetry } from "../_shared/invokeFinalizeTripCapture.ts";
import { finalizeTipWindowCaptureImmediate } from "../_shared/tipWindowImmediateFinalizeSSOT.ts";
import { postTripEarningNetCanonical } from "../_shared/canonicalTypedWalletPostingSSOT.ts";
import {
  creditTripEarningPending,
  pendingEntitlementAmountPence,
} from "../_shared/tripEarningPendingSSOT.ts";
import { recoverMissingPendingOnIdempotentComplete } from "./lib/idempotentCompletePendingRecovery.ts";
import { flushCompleteTripO4Stages } from "./lib/completeTripO4StageFlush.ts";
import { isCustomerAppTipChannelEligible } from "../_shared/tipChannelEligibilitySSOT.ts";
import {
  TIP_WINDOW_MS,
  TIP_WINDOW_STATUS,
} from "../_shared/tipWindowConstants.ts";
import {
  decideTipWindowPersistPath,
  isCompleteTripB4aEnabled,
} from "../_shared/completeTripB4aSSOT.ts";
import {
  isCompleteTripB4bEnabled,
  shouldParalleliseTipSetupReads,
} from "../_shared/completeTripB4bSSOT.ts";
import {
  isArrivePickupB5Enabled,
  shouldSkipPostWaitingTripSelect,
} from "../_shared/arrivePickupB5SSOT.ts";
import {
  buildTipWindowSettlementUpdate,
  isAuthoritativeTipWindowPersisted,
  tipWindowReturningHasAllFields,
  type ExpectedOpenTipWindow,
} from "../_shared/tipWindowPersistDecisionSSOT.ts";
import {
  evaluateFarFromLocationGate,
  type FarFromLocationKind,
} from "../_shared/farFromLocationGate.ts";
import { invoiceTipPenceFromConfirmedCapture, isFareCapturedBlockingTipWindow } from "../_shared/tripPaymentFinalised.ts";
import {
  isTipWindowProcessing,
  isTripPaymentFinalised,
} from "../_shared/tripPaymentFinalised.ts";
import {
  isCardPaymentMethod,
  recordTripCaptureFailure,
  requiresProviderSettlement,
} from "./lib/digitalPaymentCapture.ts";
import { tripProviderOrderId } from "../_shared/tripPaymentProviderSSOT.ts";
import {
  deliverCustomerLifecycleNotify,
  persistCustomerLifecycleNotifyIntent,
} from "../_shared/customerLifecycleNotifyDurable.ts";
import { finalizeRideAssignmentSideEffects } from "../_shared/rideAssignmentFinalize.ts";
import { assertPlatformCollectedCompletionPaymentGate } from "../_shared/executeFareIncreaseModificationPayment.ts";
import { scheduleEdgeBackground } from "../_shared/scheduleEdgeBackground.ts";
import { clearDriverCurrentTripIfMatches } from "../_shared/clearDriverCurrentTripSSOT.ts";
import {
  createStopWorkflowLifecyclePerfClock,
  normalizeLifecyclePerfId,
  type StopWorkflowLifecyclePerfClock,
} from "./lib/stopWorkflowLifecyclePerf.ts";

const RATE_LIMIT_CONFIG = {
  limit: 60,
  windowMs: 60000,
  keyPrefix: 'stop-workflow'
};

/**
 * Bug #48: feed ops_detect_5xx_spikes / edge failure alerts on application 500s.
 * Boot-time import failures never reach this path — CI import locks cover those.
 */
let stopWorkflowRequestStartedAtMs = Date.now();
let stopWorkflowRequestTripId: string | null = null;
let stopWorkflowRequestAction: string | null = null;
let stopWorkflowRequestId: string | null = null;
let stopWorkflowErrorLogged = false;
/** Batch O2 — per-request cold/warm hint for ops correlation. */
let stopWorkflowColdStartHint: boolean | null = null;
/** B4-0 / O4 — latest complete_trip stage snapshot for error-path ops (marks only). */
let stopWorkflowCompleteStagesMs: Record<string, number> | null = null;
let stopWorkflowCompleteDurationsMs: Record<string, number | null> | null = null;
let stopWorkflowCompletePerfId: string | null = null;

function errorResponse(
  ...args: Parameters<typeof baseErrorResponse>
): Response {
  const res = baseErrorResponse(...args);
  const isComplete = stopWorkflowRequestAction === "complete_trip";
  const shouldLogCompleteStages =
    isComplete &&
    stopWorkflowCompleteStagesMs != null &&
    !stopWorkflowErrorLogged;
  const shouldLog5xx = res.status >= 500 && !stopWorkflowErrorLogged;
  if (shouldLogCompleteStages || shouldLog5xx) {
    stopWorkflowErrorLogged = true;
    const duration_ms = Date.now() - stopWorkflowRequestStartedAtMs;
    const slowComplete = isComplete && duration_ms >= 2000;
    finishEdgeRequestLog("stop-workflow", duration_ms, {
      http_status: res.status,
      trip_id: stopWorkflowRequestTripId,
      action: stopWorkflowRequestAction,
      ...(stopWorkflowRequestId ? { request_id: stopWorkflowRequestId } : {}),
      ...(stopWorkflowCompletePerfId
        ? { perf_id: stopWorkflowCompletePerfId }
        : {}),
      ...(stopWorkflowColdStartHint != null
        ? { cold_start_hint: stopWorkflowColdStartHint }
        : {}),
      ...(stopWorkflowCompleteStagesMs
        ? { stages_ms: stopWorkflowCompleteStagesMs }
        : {}),
      ...(stopWorkflowCompleteDurationsMs
        ? { complete_trip_durations_ms: stopWorkflowCompleteDurationsMs }
        : {}),
      ...(slowComplete ? { slow_path: true } : {}),
      success: false,
      ...(isComplete ? { complete_trip_outcome: "failure" } : {}),
    });
  }
  return res;
}

const nonNegInt = (value: unknown): number => {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
};

const VALID_ACTIONS = [
  'start_journey_to_pickup',
  'arrive_pickup',
  'start_trip',
  'arrive_stop',
  'next_stop',
  'drive_to_next',
  'complete_trip',
  'driver_cancel',
  'cancel_queued_stacked',
];

/**
 * MULTI-STOP WORKFLOW EDGE FUNCTION
 * 
 * Actions:
 * A) arrive_pickup - Mark pickup (stop_index=0) as ARRIVED, set arrived_at
 * B) start_trip - Set started_at, advance to next stop (index 1+)
 * C) arrive_stop - Mark current stop as ARRIVED (for stops after pickup)
 * D) next_stop - Advance to next stop (skip any SKIPPED)
 * E) complete_trip - End the trip (only when at final stop)
 * 
 * Rules:
 * - current_stop_index can NEVER revert backwards
 * - Stops advance in sequence without jumps
 * - Idempotent operations (safe to retry)
 */

type StopStatus = 'pending' | 'current' | 'completed' | 'skipped';
type TripStatus =
  | 'accepted'
  | 'driver_assigned'
  | 'confirmed'
  | 'arrived'
  | 'arrived_pickup'
  | 'arrived_at_pickup'
  | 'in_progress'
  | 'completed'
  | 'cancelled';

const ARRIVED_AT_PICKUP_STATUSES = new Set([
  'arrived',
  'arrived_pickup',
  'arrived_at_pickup',
  'at_pickup',
  'pickup_waiting',
]);

const CAN_ARRIVE_FROM_STATUSES = new Set([
  'driver_assigned',
  'accepted',
  'confirmed',
  'en_route',
  'en_route_to_pickup',
  'driver_en_route',
  'enroute_to_pickup',
  'driver_arriving',
  'queued',
]);

const CANONICAL_ARRIVED_STATUS: TripStatus = 'arrived_at_pickup';

/** Terminal trips cannot be progressed via stop-workflow. */
const TRIP_TERMINAL_STATUSES = new Set([
  'cancelled',
  'canceled',
  'customer_cancelled',
  'driver_cancelled',
  'completed',
  'no_show',
  'no-show',
  'expired',
  'declined',
]);

/**
 * Columns safe to write when PostgREST reports missing schema (PGRST204).
 * Includes pass-2 multi-stop fields from 20260606120000 so stop waiting /
 * destination mirrors are not silently dropped on retry.
 */
const PROD_SAFE_TRIP_COLUMNS = new Set([
  'started_at',
  'status',
  'current_stop_index',
  'current_stop_id',
  'current_destination_index',
  'current_destination_type',
  'arrived_at',
  'pickup_arrived_at',
  'pickup_waiting_started_at',
  'completed_at',
  'updated_at',
  'total_waiting_charge_pence',
  'waiting_charge_pence',
  'stop_charge_total_pence',
  'paid_waiting_started_at',
  'pickup_waiting_charge_pence',
  'pickup_paid_waiting_started_at',
  'pickup_waiting_finalized_at',
  'pickup_waiting_intervals_charged',
  'pickup_waiting_chargeable_seconds',
  'pickup_waiting_last_tick_at',
  'free_wait_expires_at',
  'grace_period_expired_at',
  'waiting_minutes',
  'stop_arrived_at',
  'stop_waiting_started_at',
  'stop_waiting_free_seconds',
  'stop_waiting_paid_started_at',
  'stop_waiting_finalized_at',
  'stop_waiting_status',
  'stop_waiting_charge_amount',
  'pickup_waiting_admin_config',
]);

function normTripStatus(status: string | null | undefined): string {
  return String(status || '').trim().toLowerCase().replace(/-/g, '_');
}

function isTripTerminalStatus(status: string | null | undefined): boolean {
  const s = normTripStatus(status);
  if (!s) return false;
  if (TRIP_TERMINAL_STATUSES.has(s)) return true;
  return s.includes('cancelled') || s.includes('canceled');
}

function pickProdSafeTripPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (PROD_SAFE_TRIP_COLUMNS.has(key)) out[key] = value;
  }
  if (!('updated_at' in out)) {
    out.updated_at = new Date().toISOString();
  }
  return out;
}

function isSchemaColumnError(err: { message?: string; code?: string } | null): boolean {
  if (!err) return false;
  const msg = String(err.message || '').toLowerCase();
  return err.code === 'PGRST204' || msg.includes('column') || msg.includes('schema cache');
}

/**
 * Atomically create/start exactly one pickup waiting instance on Arrived.
 * Prefer DB RPC start_pickup_waiting_on_arrive (FOR UPDATE + trigger freeze).
 * Idempotent: never reset an existing pickup_waiting_started_at.
 */
async function ensurePickupWaitingStarted(
  supabase: ReturnType<typeof createClient>,
  tripId: string,
  trip: { arrived_at?: string | null; pickup_waiting_started_at?: string | null },
  pickupStop: { id: string; arrived_at?: string | null; waiting_started_at?: string | null } | null | undefined,
  now: string,
): Promise<
  | { ok: true; startedAt: string; tripRow: TripWaitingBillingCtx | null }
  | { ok: false; error: string }
> {
  if (trip.pickup_waiting_started_at) {
    return {
      ok: true,
      startedAt: trip.pickup_waiting_started_at,
      tripRow: null,
    };
  }

  const { data: rpcData, error: rpcError } = await supabase.rpc(
    "start_pickup_waiting_on_arrive",
    { p_trip_id: tripId, p_now: now },
  );

  if (!rpcError && rpcData && typeof rpcData === "object") {
    const row = rpcData as Record<string, unknown>;
    if (row.ok === true && typeof row.started_at === "string" && row.started_at.trim()) {
      console.log("[stop-workflow] PICKUP_WAITING_STARTED", {
        trip_id: tripId,
        pickup_waiting_started_at: row.started_at,
        via: "start_pickup_waiting_on_arrive",
        already_started: row.already_started === true,
      });
      return {
        ok: true,
        startedAt: row.started_at,
        tripRow: {
          pickup_waiting_started_at: row.started_at as string,
          pickup_waiting_admin_config: row.pickup_waiting_admin_config ?? null,
          free_wait_expires_at:
            typeof row.free_wait_expires_at === "string" ? row.free_wait_expires_at : null,
          arrived_at: (row.arrived_at as string | null) ?? trip.arrived_at ?? null,
          pickup_arrived_at: (row.pickup_arrived_at as string | null) ?? null,
          pickup_waiting_charge_pence:
            typeof row.pickup_waiting_charge_pence === "number"
              ? row.pickup_waiting_charge_pence
              : 0,
          pickup_waiting_counted_seconds:
            typeof row.pickup_waiting_counted_seconds === "number"
              ? row.pickup_waiting_counted_seconds
              : 0,
          service_area_id: (row.service_area_id as string | null) ?? null,
          vehicle_type_id: (row.vehicle_type_id as string | null) ?? null,
          driver_id: (row.driver_id as string | null) ?? null,
        } as TripWaitingBillingCtx,
      };
    }
    if (row.ok === false && typeof row.error === "string") {
      return { ok: false, error: row.error };
    }
  }

  if (rpcError) {
    console.warn("[stop-workflow] PICKUP_WAITING_RPC_FALLBACK", {
      trip_id: tripId,
      message: rpcError.message,
    });
  }

  // Fallback: legacy Edge UPDATE path (pre-migration / RPC unavailable).
  const waitingStartAt = now;
  const tripPayload: Record<string, unknown> = {
    pickup_waiting_started_at: waitingStartAt,
    updated_at: now,
  };
  if (trip.arrived_at) {
    tripPayload.pickup_arrived_at = trip.arrived_at;
  }
  const { data: updated, error } = await supabase
    .from("trips")
    .update(tripPayload)
    .eq("id", tripId)
    .select(ARRIVE_WAITING_TRIP_SELECT)
    .single();
  if (error) {
    const safe = await updateTripSafe(supabase, tripId, tripPayload);
    if (safe.error) {
      console.error("[stop-workflow] PICKUP_WAITING_START_FAILED", {
        trip_id: tripId,
        message: safe.error.message,
      });
      return { ok: false, error: safe.error.message };
    }
  }
  if (pickupStop?.id && !pickupStop.waiting_started_at) {
    void supabase
      .from("trip_stops")
      .update({
        waiting_started_at: waitingStartAt,
        updated_at: now,
      })
      .eq("id", pickupStop.id);
  }
  console.log("[stop-workflow] PICKUP_WAITING_STARTED", {
    trip_id: tripId,
    pickup_waiting_started_at: waitingStartAt,
    via: "edge_update_fallback",
  });
  return {
    ok: true,
    startedAt: waitingStartAt,
    tripRow: (updated as TripWaitingBillingCtx | null) ?? null,
  };
}

/**
 * Freeze pickup waiting on Start Trip from counted in-radius seconds only.
 * Never charge full wall-time from pickup_waiting_started_at.
 */
async function finalizePickupWaitingOnStartTrip(
  supabase: ReturnType<typeof createClient>,
  trip: TripWaitingBillingCtx & {
    id?: string;
    stop_waiting_charge_pence?: number | null;
    pickup_latitude?: number | null;
    pickup_longitude?: number | null;
  },
  tripId: string,
  nowIso: string,
  opts?: {
    driverLat?: number;
    driverLng?: number;
    pickupLat?: number | null;
    pickupLng?: number | null;
  },
): Promise<{
  pickup_waiting_charge_pence: number;
  intervals_charged: number;
  already_finalized: boolean;
  counted_seconds: number;
}> {
  if (trip.pickup_waiting_finalized_at) {
    return {
      pickup_waiting_charge_pence: trip.pickup_waiting_charge_pence ?? 0,
      intervals_charged: trip.pickup_waiting_intervals_charged ?? 0,
      already_finalized: true,
      counted_seconds: 0,
    };
  }

  const startedAt =
    typeof trip.pickup_waiting_started_at === 'string' && trip.pickup_waiting_started_at.trim()
      ? trip.pickup_waiting_started_at
      : null;

  if (!startedAt) {
    await updateTripSafe(supabase, tripId, {
      pickup_waiting_finalized_at: nowIso,
      pickup_waiting_charge_pence: trip.pickup_waiting_charge_pence ?? 0,
      pickup_waiting_intervals_charged: 0,
      pickup_waiting_counted_seconds: 0,
      updated_at: nowIso,
    });
    return {
      pickup_waiting_charge_pence: trip.pickup_waiting_charge_pence ?? 0,
      intervals_charged: 0,
      already_finalized: false,
      counted_seconds: 0,
    };
  }

  const frozenOnly = resolveFrozenWaitingConfigOrNull(trip.pickup_waiting_admin_config);
  const live =
    frozenOnly == null
      ? await loadAdminWaitingConfig(
        supabase,
        trip.service_area_id ?? null,
        trip.vehicle_type_id ?? null,
      )
      : null;
  const config =
    frozenOnly ??
    resolveFrozenOrLiveWaitingConfig(trip.pickup_waiting_admin_config, live!);

  const pickupLat = opts?.pickupLat ?? trip.pickup_latitude ?? null;
  const pickupLng = opts?.pickupLng ?? trip.pickup_longitude ?? null;
  const driverId = trip.driver_id ?? null;
  // D4: Start Trip before scheduled_at must not count pre-scheduled pickup time.
  const finalizeEligibleFromMs = eligibleFromMsForPickupTrip(
    trip as {
      arrived_at?: string | null;
      pickup_arrived_at?: string | null;
      scheduled_at?: string | null;
      is_scheduled?: boolean | null;
    },
  );
  if (driverId && pickupLat != null && pickupLng != null) {
    await syncWaitingGeofenceClock(supabase, {
      tripId,
      driverId,
      locationType: 'pickup',
      target: {
        lat: pickupLat,
        lng: pickupLng,
        radiusMeters: resolveEffectiveWaitingRadiusMeters(
          config.pickup_radius_meters,
          config.pickup_radius_enabled,
        ),
        radiusEnabled: config.pickup_radius_enabled,
      },
      bodyLat: opts?.driverLat ?? null,
      bodyLng: opts?.driverLng ?? null,
      nowIso,
      eligibleFromMs: finalizeEligibleFromMs,
    });
  }

  const countedSeconds = await closeOpenWaitingSegments(supabase, {
    tripId,
    locationType: 'pickup',
    nowIso,
    eligibleFromMs: finalizeEligibleFromMs,
  });

  if (!config.pickup_paid_waiting_enabled || !config.config_available) {
    await updateTripSafe(supabase, tripId, {
      pickup_waiting_finalized_at: nowIso,
      pickup_waiting_charge_pence: 0,
      pickup_waiting_intervals_charged: 0,
      pickup_waiting_counted_seconds: countedSeconds,
      free_wait_expires_at:
        trip.free_wait_expires_at ??
        new Date(
          new Date(startedAt).getTime() + config.free_pickup_waiting_seconds * 1000,
        ).toISOString(),
      updated_at: nowIso,
    });
    return {
      pickup_waiting_charge_pence: 0,
      intervals_charged: 0,
      already_finalized: false,
      counted_seconds: countedSeconds,
    };
  }

  const charged = computePickupChargeFromCountedSeconds({
    countedSeconds,
    freeWaitSeconds: config.free_pickup_waiting_seconds,
    ratePencePerMinute: config.pickup_paid_waiting_rate_pence_per_minute,
    intervalSeconds: config.waiting_charge_interval_seconds,
    maxMinutes: config.pickup_waiting_max_minutes,
  });
  const paidSeconds = Math.max(
    0,
    countedSeconds - config.free_pickup_waiting_seconds,
  );

  const stopWaiting = trip.stop_waiting_charge_pence ?? 0;
  const updatePayload: Record<string, unknown> = {
    pickup_waiting_finalized_at: nowIso,
    pickup_waiting_charge_pence: charged.charge_pence,
    pickup_waiting_intervals_charged: charged.intervals_charged,
    pickup_waiting_chargeable_seconds: charged.paid_seconds_capped,
    pickup_waiting_counted_seconds: countedSeconds,
    pickup_waiting_last_tick_at: nowIso,
    total_waiting_charge_pence: charged.charge_pence + stopWaiting,
    waiting_charge_pence: charged.charge_pence + stopWaiting,
    updated_at: nowIso,
  };
  if (!trip.pickup_paid_waiting_started_at && charged.charge_pence > 0) {
    updatePayload.pickup_paid_waiting_started_at = nowIso;
  }
  if (!trip.grace_period_expired_at && paidSeconds > 0) {
    updatePayload.grace_period_expired_at = nowIso;
  }

  await updateTripSafe(supabase, tripId, updatePayload);
  console.log('[stop-workflow] PICKUP_WAITING_FINALIZED_ON_START_TRIP', {
    trip_id: tripId,
    pickup_waiting_charge_pence: charged.charge_pence,
    intervals_charged: charged.intervals_charged,
    interval_seconds: charged.interval_seconds,
    paid_seconds: charged.paid_seconds_capped,
    counted_in_radius_seconds: countedSeconds,
    rate_pence_per_minute: config.pickup_paid_waiting_rate_pence_per_minute,
    note: 'charge_from_counted_segments_not_wall_time',
  });

  return {
    pickup_waiting_charge_pence: charged.charge_pence,
    intervals_charged: charged.intervals_charged,
    already_finalized: false,
    counted_seconds: countedSeconds,
  };
}

/** Update trips using full payload when migration columns exist; fall back to prod-safe subset. */
async function updateTripSafe(
  supabase: ReturnType<typeof createClient>,
  tripId: string,
  payload: Record<string, unknown>,
): Promise<{ error: { message: string; code?: string } | null }> {
  const full = { ...payload };
  if (!full.updated_at) full.updated_at = new Date().toISOString();

  const { error: fullErr } = await supabase.from('trips').update(full).eq('id', tripId);
  if (!fullErr) return { error: null };

  if (!isSchemaColumnError(fullErr)) {
    return { error: fullErr };
  }

  console.warn('[stop-workflow] trip update retry with prod-safe columns:', fullErr.message);
  const minimal = pickProdSafeTripPayload(full);
  const { error: retryErr } = await supabase.from('trips').update(minimal).eq('id', tripId);
  return { error: retryErr };
}

interface WorkflowRequest {
  trip_id: string;
  driver_id: string;
  action:
    | 'arrive_pickup'
    | 'start_trip'
    | 'arrive_stop'
    | 'next_stop'
    | 'drive_to_next'
    | 'complete_trip'
    | 'driver_cancel'
    | 'cancel_queued_stacked';
  cancel_reason?: string;
  driver_lat?: number;
  driver_lng?: number;
  /** Explicit Yes from Driver far-from confirmation modal. */
  far_confirm?: boolean;
  location_accuracy_m?: number;
  location_timestamp?: string;
  stop_id?: string;
  /** Client tap correlation id — folded into Edge stages / ops_logs. */
  perf_id?: string;
}

type DispatchWaitingSettings = {
  enable_stop_waiting_charge?: boolean;
  stop_radius_enabled?: boolean;
  stop_radius_meters?: number;
  stop_waiting_charge_interval_seconds?: number;
  stop_waiting_grace_period_seconds?: number;
  stop_waiting_rate_pence_per_minute?: number;
  stop_waiting_max_minutes?: number | null;
  pickup_radius_enabled?: boolean;
  pickup_radius_meters?: number;
  /** Internal: which table supplied stop radius (for observability). */
  _stop_radius_source?: 'dispatch_settings' | 'stop_waiting_settings';
};

type TripStopRow = {
  id: string;
  stop_index?: number;
  type: string;
  status?: string;
  lat?: number | null;
  lng?: number | null;
  arrived_at?: string | null;
  waiting_charge_active?: boolean | null;
  waiting_started_at?: string | null;
  waiting_stopped_at?: string | null;
  waiting_total_amount_pence?: number | null;
};

/** Haversine distance in meters */
function haversineMeters(lat1: number, lng1: number, lat2: number, lng2: number): number {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

type StopRadiusCheckResult =
  | { ok: true }
  | {
    ok: false;
    current_distance_meters: number;
    required_radius_meters: number;
  };

const OUTSIDE_RADIUS_ERROR = 'OUTSIDE_RADIUS';

/** Standard blocked response when driver is outside admin pickup/stop radius. */
function outsideRadiusResponse(
  scope: 'pickup' | 'stop',
  check: Extract<StopRadiusCheckResult, { ok: false }>,
): Response {
  const distanceM =
    check.current_distance_meters >= 0 ? check.current_distance_meters : null;
  const allowedM = check.required_radius_meters;
  const message =
    distanceM != null
      ? scope === 'pickup'
        ? `You must be within ${allowedM}m of the pickup. Currently ${distanceM}m away.`
        : `You must be within ${allowedM}m of the stop. Currently ${distanceM}m away.`
      : scope === 'pickup'
        ? 'Driver location is required to arrive at pickup.'
        : 'Driver location is required to arrive at this stop.';

  return errorResponse(OUTSIDE_RADIUS_ERROR, message, 400, {
    blocked_reason: OUTSIDE_RADIUS_ERROR,
    scope,
    distance_meters: distanceM,
    allowed_radius_meters: allowedM,
    current_distance_meters: distanceM,
    required_radius_meters: allowedM,
  });
}

type ResolvedWaitingRadius = {
  enabled: boolean;
  meters: number | null;
  source: 'dispatch_settings' | 'stop_waiting_settings' | 'missing' | 'default_100m';
};

function resolveWaitingRadius(
  scope: 'pickup' | 'stop',
  settings: DispatchWaitingSettings,
  tripId?: string,
): ResolvedWaitingRadius {
  const enabled = scope === 'pickup'
    ? settings.pickup_radius_enabled ?? true
    : settings.stop_radius_enabled ?? true;
  const raw = scope === 'pickup'
    ? settings.pickup_radius_meters
    : settings.stop_radius_meters;
  const source = scope === 'stop' && settings._stop_radius_source === 'stop_waiting_settings'
    ? 'stop_waiting_settings'
    : typeof raw === 'number' && raw > 0
      ? 'dispatch_settings'
      : 'missing';
  const configured = typeof raw === 'number' && raw > 0 ? raw : null;
  // When radius is enabled but meters missing/0 → default 100m (normal pickup/stop).
  const meters = enabled
    ? resolveEffectiveWaitingRadiusMeters(configured, true)
    : configured;

  if (meters != null) {
    console.log('[stop-workflow] WAITING_RADIUS_BACKEND_USED', {
      trip_id: tripId ?? null,
      scope,
      allowed_radius_meters: meters,
      radius_enabled: enabled,
      source: configured != null ? source : 'default_100m',
    });
  } else {
    console.log('[stop-workflow] WAITING_RADIUS_MISSING_CONFIG', {
      trip_id: tripId ?? null,
      scope,
      radius_enabled: enabled,
    });
  }

  return { enabled, meters, source: configured != null ? source : 'default_100m' as ResolvedWaitingRadius['source'] };
}

function enrichWaitingRadiusSuccessFields(
  base: Record<string, unknown>,
  waitingResult: PickupWaitingStartResult | StopWaitingStartResult,
): Record<string, unknown> {
  const arrivalRecorded = true;
  const waitingStatus = waitingResult.waiting_status;
  const distanceMeters = waitingResult.distance_meters ?? null;
  const allowedRadiusMeters = waitingResult.allowed_radius_meters ?? null;
  return {
    ...base,
    arrival_recorded: arrivalRecorded,
    arrivalRecorded,
    waiting_status: waitingStatus,
    waitingStatus,
    distance_meters: distanceMeters,
    distanceMeters,
    allowed_radius_meters: allowedRadiusMeters,
    allowedRadiusMeters,
  };
}

type TripWaitingBillingCtx = {
  service_area_id?: string | null;
  vehicle_type_id?: string | null;
  driver_id?: string | null;
  arrived_at?: string | null;
  pickup_arrived_at?: string | null;
  driver_arrived_at?: string | null;
  pickup_waiting_started_at?: string | null;
  pickup_waiting_admin_config?: unknown;
  free_wait_expires_at?: string | null;
  pickup_waiting_finalized_at?: string | null;
  pickup_waiting_intervals_charged?: number | null;
  stop_arrived_at?: string | null;
  pickup_paid_waiting_started_at?: string | null;
  pickup_waiting_charge_pence?: number | null;
  grace_period_expired_at?: string | null;
  stop_waiting_paid_started_at?: string | null;
  stop_waiting_charge_pence?: number | null;
  stop_waiting_status?: string | null;
  total_waiting_charge_pence?: number | null;
};

/** Merge stub re-select with original trip so SA / vehicle SSOT is never dropped. */
function mergeTripWaitingCtx(
  original: TripWaitingBillingCtx,
  stub: TripWaitingBillingCtx | null | undefined,
): TripWaitingBillingCtx {
  return {
    ...original,
    ...(stub ?? {}),
    service_area_id: stub?.service_area_id ?? original.service_area_id ?? null,
    vehicle_type_id: stub?.vehicle_type_id ?? original.vehicle_type_id ?? null,
    pickup_waiting_started_at:
      stub?.pickup_waiting_started_at ?? original.pickup_waiting_started_at ?? null,
    pickup_waiting_admin_config:
      stub?.pickup_waiting_admin_config ?? original.pickup_waiting_admin_config ?? null,
    free_wait_expires_at: stub?.free_wait_expires_at ?? original.free_wait_expires_at ?? null,
    arrived_at: stub?.arrived_at ?? original.arrived_at ?? null,
    pickup_arrived_at: stub?.pickup_arrived_at ?? original.pickup_arrived_at ?? null,
  };
}

const ARRIVE_WAITING_TRIP_SELECT =
  "id, status, arrived_at, pickup_arrived_at, pickup_waiting_started_at, pickup_waiting_admin_config, free_wait_expires_at, pickup_waiting_charge_pence, pickup_paid_waiting_started_at, pickup_waiting_finalized_at, pickup_waiting_intervals_charged, pickup_waiting_counted_seconds, stop_waiting_counted_seconds, waiting_geofence_status, waiting_geofence_distance_m, service_area_id, vehicle_type_id, driver_id, confirmed_driver_id, financial_model, driver_net_pence, driver_net_before_tip_pence, airport_charge_pence, commissionable_fare_pence, scheduled_at, is_scheduled, updated_at";

function resolveWaitingStatusFromResult(
  waitingResult: PickupWaitingStartResult | StopWaitingStartResult,
):
  | "not_started"
  | "blocked_outside_radius"
  | "free_waiting"
  | "awaiting_scheduled_pickup" {
  if (waitingResult.waiting_status === "blocked_outside_radius") {
    return "blocked_outside_radius";
  }
  if (waitingResult.waiting_status === "awaiting_scheduled_pickup") {
    return "awaiting_scheduled_pickup";
  }
  if (waitingResult.waiting_status === "free_waiting") return "free_waiting";
  return "not_started";
}

function tripWaitingBillingFields(trip: TripWaitingBillingCtx): Record<string, unknown> {
  return {
    pickup_waiting_paid_started_at: trip.pickup_paid_waiting_started_at ?? null,
    pickup_waiting_charge_pence: trip.pickup_waiting_charge_pence ?? 0,
    active_stop_waiting_state: trip.stop_waiting_status ?? null,
    stop_waiting_paid_started_at: trip.stop_waiting_paid_started_at ?? null,
    stop_waiting_charge_pence: trip.stop_waiting_charge_pence ?? 0,
    pickup_waiting_counted_seconds:
      (trip as { pickup_waiting_counted_seconds?: number | null }).pickup_waiting_counted_seconds ?? 0,
    stop_waiting_counted_seconds:
      (trip as { stop_waiting_counted_seconds?: number | null }).stop_waiting_counted_seconds ?? 0,
    waiting_geofence_status:
      (trip as { waiting_geofence_status?: string | null }).waiting_geofence_status ?? null,
  };
}

async function enrichArrivalWaitingSnapshot(
  supabase: ReturnType<typeof createClient>,
  base: Record<string, unknown>,
  waitingResult: PickupWaitingStartResult | StopWaitingStartResult,
  ctx: {
    scope: "pickup" | "stop";
    trip: TripWaitingBillingCtx;
    trip_id?: string;
    stop?: { arrived_at?: string | null };
  },
): Promise<Record<string, unknown>> {
  const existingFrozen = ctx.trip.pickup_waiting_admin_config;
  // Skip Admin round-trips when trip already has a usable freeze (idempotent Arrive / re-entry).
  const frozenOnly =
    ctx.scope === "pickup" ? resolveFrozenWaitingConfigOrNull(existingFrozen) : null;
  const liveConfig =
    frozenOnly == null
      ? await loadAdminWaitingConfig(
        supabase,
        ctx.trip.service_area_id ?? null,
        ctx.trip.vehicle_type_id ?? null,
      )
      : null;
  const config: AdminWaitingConfigSnapshot =
    frozenOnly ??
    (ctx.scope === "pickup" && existingFrozen && liveConfig
      ? resolveFrozenOrLiveWaitingConfig(existingFrozen, liveConfig)
      : liveConfig!);

  if (ctx.scope === "pickup" && ctx.trip_id) {
    const waitingAnchorIso =
      typeof ctx.trip.pickup_waiting_started_at === "string" &&
        ctx.trip.pickup_waiting_started_at.trim()
        ? ctx.trip.pickup_waiting_started_at
        : null;
    // D4: free-wait clock starts at max(arrived, scheduled_at), not early Arrived alone.
    const eligibleFromMs = eligibleFromMsForPickupTrip({
      arrived_at: ctx.trip.arrived_at ?? null,
      pickup_arrived_at: ctx.trip.pickup_arrived_at ?? null,
      scheduled_at: (ctx.trip as { scheduled_at?: string | null }).scheduled_at ?? null,
      is_scheduled: (ctx.trip as { is_scheduled?: boolean | null }).is_scheduled ?? null,
    });
    const freeWaitAnchorMs =
      eligibleFromMs != null && Number.isFinite(eligibleFromMs)
        ? eligibleFromMs
        : waitingAnchorIso
        ? Date.parse(waitingAnchorIso)
        : NaN;
    const freeWaitExpiresAt = Number.isFinite(freeWaitAnchorMs)
      ? new Date(
        freeWaitAnchorMs + config.free_pickup_waiting_seconds * 1000,
      ).toISOString()
      : null;

    const existingObj =
      existingFrozen && typeof existingFrozen === "object" && !Array.isArray(existingFrozen)
        ? (existingFrozen as Record<string, unknown>)
        : {};
    const alreadyFareFrozen = existingObj.pickup_grace_source === "fare_pricing";
    const alreadyPersisted =
      typeof existingObj.frozen_at === "string" &&
      existingObj.frozen_at.trim().length > 0 &&
      (typeof ctx.trip.free_wait_expires_at === "string" &&
        ctx.trip.free_wait_expires_at.trim().length > 0);

    // Bug #59 / #52: never keep a free_wait stamp earlier than the scheduled floor
    // (MK-261120-001 stamped arrived+3m while scheduled_at was later).
    const stampedFreeWaitMs =
      typeof ctx.trip.free_wait_expires_at === "string"
        ? Date.parse(ctx.trip.free_wait_expires_at)
        : NaN;
    const correctFreeWaitMs =
      typeof freeWaitExpiresAt === "string" ? Date.parse(freeWaitExpiresAt) : NaN;
    const freeWaitNeedsFloorCorrection =
      Number.isFinite(correctFreeWaitMs) &&
      (!Number.isFinite(stampedFreeWaitMs) || stampedFreeWaitMs < correctFreeWaitMs - 500);

    // Always MERGE provenance; never replace a good freeze with a bare snapshot
    // that strips waiting_context / driver_id / frozen_at.
    const frozenConfig: Record<string, unknown> = alreadyFareFrozen
      ? {
        ...existingObj,
        waiting_context: existingObj.waiting_context ?? "pickup",
        driver_id: existingObj.driver_id ?? ctx.trip.driver_id ?? null,
        service_area_id: existingObj.service_area_id ?? ctx.trip.service_area_id ?? null,
        vehicle_type_id: existingObj.vehicle_type_id ?? ctx.trip.vehicle_type_id ?? null,
        trip_id: existingObj.trip_id ?? ctx.trip_id,
        frozen_at: existingObj.frozen_at ?? new Date().toISOString(),
      }
      : {
        ...existingObj,
        ...config,
        waiting_context: "pickup",
        driver_id: ctx.trip.driver_id ?? null,
        service_area_id: ctx.trip.service_area_id ?? null,
        vehicle_type_id: ctx.trip.vehicle_type_id ?? null,
        trip_id: ctx.trip_id,
        frozen_at: existingObj.frozen_at ?? new Date().toISOString(),
      };

    // Skip redundant persist when freeze + free_wait already durable — unless
    // Bug #59 floor correction must rewrite an early-arrival free_wait stamp.
    if (!alreadyPersisted || !frozenOnly || freeWaitNeedsFloorCorrection) {
      const { error: cfgErr } = await updateTripSafe(supabase, ctx.trip_id, {
        pickup_waiting_admin_config: frozenConfig,
        ...(freeWaitExpiresAt &&
          (!ctx.trip.free_wait_expires_at || freeWaitNeedsFloorCorrection)
          ? { free_wait_expires_at: freeWaitExpiresAt }
          : freeWaitExpiresAt && !alreadyFareFrozen
          ? { free_wait_expires_at: freeWaitExpiresAt }
          : {}),
      });
      if (cfgErr) {
        console.warn("[stop-workflow] PICKUP_WAITING_ADMIN_CONFIG_PERSIST_FAILED", {
          trip_id: ctx.trip_id,
          message: cfgErr.message,
        });
      } else {
        console.log("[stop-workflow] PICKUP_WAITING_ADMIN_CONFIG_PERSISTED", {
          trip_id: ctx.trip_id,
          free_pickup_waiting_seconds: config.free_pickup_waiting_seconds,
          free_wait_expires_at: freeWaitExpiresAt,
          pickup_grace_source: config.pickup_grace_source,
          skipped_admin_reload: frozenOnly != null,
        });
      }
    }
  }

  const radiusFields = enrichWaitingRadiusSuccessFields(base, waitingResult);
  const billing = tripWaitingBillingFields(ctx.trip);

  const driverArrivedAt =
    ctx.trip.pickup_arrived_at ??
    ctx.trip.driver_arrived_at ??
    ctx.trip.arrived_at ??
    null;
  const waitingStartedAt =
    typeof ctx.trip.pickup_waiting_started_at === "string" &&
      ctx.trip.pickup_waiting_started_at.trim()
      ? ctx.trip.pickup_waiting_started_at
      : null;
  const pickupWaitingStatus =
    ctx.scope === "pickup"
      ? resolveWaitingStatusFromResult(waitingResult)
      : waitingStartedAt
        ? "free_waiting"
        : "not_started";
  // Timer/free-wait projection must anchor to pickup_waiting_started_at only.
  // No-show / grace remaining use in-radius counted seconds (segment clock).
  const pickupCountedSeconds = Math.max(
    0,
    Math.floor(
      Number(
        (ctx.trip as { pickup_waiting_counted_seconds?: number | null })
          .pickup_waiting_counted_seconds ?? 0,
      ),
    ),
  );
  const pickupSnapshot = buildPickupWaitingSnapshot({
    driverArrivedAt: waitingStartedAt,
    waitingStatus: waitingStartedAt
      ? (pickupWaitingStatus as
        | "not_started"
        | "blocked_outside_radius"
        | "free_waiting"
        | "awaiting_scheduled_pickup")
      : "not_started",
    config,
    countedInRadiusSeconds: waitingStartedAt ? pickupCountedSeconds : null,
    scheduledAtIso: (ctx.trip as { scheduled_at?: string | null }).scheduled_at ?? null,
    isScheduledOrigin:
      (ctx.trip as { is_scheduled?: boolean | null }).is_scheduled === true ||
      Boolean((ctx.trip as { scheduled_at?: string | null }).scheduled_at),
  });

  const stopArrivedAt = ctx.trip.stop_arrived_at ?? ctx.stop?.arrived_at ?? null;
  const stopWaitingStatus =
    ctx.scope === "stop"
      ? resolveWaitingStatusFromResult(waitingResult)
      : stopArrivedAt
        ? "free_waiting"
        : "not_started";
  const stopSnapshot = buildStopWaitingSnapshot({
    stopArrivedAt,
    waitingStatus: stopWaitingStatus,
    config,
  });

  const freeWaitExpiresAt =
    waitingStartedAt != null
      ? (pickupSnapshot.pickup_waiting_free_expires_at ??
        ctx.trip.free_wait_expires_at)
      : null;
  const scheduledAtIso =
    (ctx.trip as { scheduled_at?: string | null }).scheduled_at ?? null;
  const earlyArrival =
    pickupSnapshot.pickup_waiting_state === "awaiting_scheduled_pickup";

  return {
    ...radiusFields,
    ...billing,
    driver_arrived_at: driverArrivedAt,
    pickup_arrived_at: driverArrivedAt,
    pickup_waiting_started_at: waitingStartedAt,
    free_wait_expires_at: freeWaitExpiresAt,
    pickup_waiting_state: pickupSnapshot.pickup_waiting_state,
    pickup_waiting_free_expires_at: freeWaitExpiresAt,
    pickup_waiting_elapsed_seconds: pickupSnapshot.pickup_waiting_elapsed_seconds,
    pickup_waiting_grace_remaining_seconds: pickupSnapshot.pickup_waiting_grace_remaining_seconds,
    no_show_eligible_at: pickupSnapshot.no_show_eligible_at,
    no_show_eligible: pickupSnapshot.no_show_eligible,
    no_show_remaining_seconds: pickupSnapshot.no_show_remaining_seconds,
    scheduled_at: scheduledAtIso,
    eligible_waiting_from_at: pickupSnapshot.eligible_waiting_from_at ?? null,
    early_arrival: earlyArrival,
    pickup_waiting_counted_seconds: pickupCountedSeconds,
    stop_waiting_counted_seconds: Math.max(
      0,
      Math.floor(
        Number(
          (ctx.trip as { stop_waiting_counted_seconds?: number | null })
            .stop_waiting_counted_seconds ?? 0,
        ),
      ),
    ),
    waiting_geofence_status:
      (ctx.trip as { waiting_geofence_status?: string | null }).waiting_geofence_status ??
      null,
    // #100 — Driver stale guards + free-window SSOT
    waiting_geofence_checked_at:
      (ctx.trip as { waiting_geofence_checked_at?: string | null })
        .waiting_geofence_checked_at ?? new Date().toISOString(),
    server_now: new Date().toISOString(),
    free_waiting_seconds:
      typeof (config as { free_pickup_waiting_seconds?: number } | null)
        ?.free_pickup_waiting_seconds === "number"
        ? (config as { free_pickup_waiting_seconds: number }).free_pickup_waiting_seconds
        : null,
    stop_arrived_at: stopSnapshot.stop_arrived_at,
    stop_waiting_state: stopSnapshot.stop_waiting_state,
    stop_waiting_free_expires_at: stopSnapshot.stop_waiting_free_expires_at,
    stop_waiting_elapsed_seconds: stopSnapshot.stop_waiting_elapsed_seconds,
    stop_waiting_grace_remaining_seconds: stopSnapshot.stop_waiting_grace_remaining_seconds,
    admin_waiting_config_snapshot: config,
    waiting_snapshot: {
      ...(ctx.scope === "pickup" ? pickupSnapshot : stopSnapshot),
      pickup_waiting_counted_seconds: pickupCountedSeconds,
      waiting_geofence_status:
        (ctx.trip as { waiting_geofence_status?: string | null }).waiting_geofence_status ??
        null,
      waiting_geofence_checked_at:
        (ctx.trip as { waiting_geofence_checked_at?: string | null })
          .waiting_geofence_checked_at ?? new Date().toISOString(),
      scheduled_at: scheduledAtIso,
      free_waiting_seconds:
        typeof (config as { free_pickup_waiting_seconds?: number } | null)
          ?.free_pickup_waiting_seconds === "number"
          ? (config as { free_pickup_waiting_seconds: number }).free_pickup_waiting_seconds
          : null,
    },
  };
}

/** Admin SSOT: dispatch_settings + stop_waiting_settings (stop radius). */
async function checkStopArrivalRadius(
  supabase: ReturnType<typeof createClient>,
  serviceAreaId: string | null,
  stop: TripStopRow,
  driverLat: number | undefined,
  driverLng: number | undefined,
  tripId?: string,
  preloadedSettings?: DispatchWaitingSettings | null,
): Promise<StopRadiusCheckResult> {
  const settings =
    preloadedSettings ??
    (await fetchDispatchWaitingSettings(supabase, serviceAreaId));
  const radius = resolveWaitingRadius('stop', settings, tripId);
  const radiusEnabled = radius.enabled;
  const radiusMeters = radius.meters;

  if (!radiusEnabled || radiusMeters == null) {
    return { ok: true };
  }

  if (stop.lat == null || stop.lng == null) {
    return { ok: true };
  }

  if (typeof driverLat !== 'number' || typeof driverLng !== 'number') {
    return {
      ok: false,
      current_distance_meters: -1,
      required_radius_meters: radiusMeters,
    };
  }

  const distance = haversineMeters(driverLat, driverLng, stop.lat, stop.lng);
  if (distance > radiusMeters) {
    return {
      ok: false,
      current_distance_meters: Math.round(distance),
      required_radius_meters: radiusMeters,
    };
  }

  return { ok: true };
}

type PickupWaitingStartResult = {
  started: boolean;
  waiting_status:
    | 'not_started'
    | 'blocked_outside_radius'
    | 'free_waiting'
    | 'awaiting_scheduled_pickup';
  allowed_radius_meters?: number | null;
  distance_meters?: number | null;
  start_error?: string;
  /** Trip waiting fields after canonical start (avoids confirming SELECT). */
  tripRow?: TripWaitingBillingCtx | null;
  startedAt?: string | null;
};

type StopWaitingStartResult = {
  started: boolean;
  waiting_status: 'not_started' | 'blocked_outside_radius' | 'free_waiting';
  graceSeconds: number;
  allowed_radius_meters?: number | null;
  distance_meters?: number | null;
  /** Geofence segment observability (money fail-closed when not opened). */
  stop_waiting_segment_created?: boolean;
  stop_waiting_segment_id?: string | null;
  stop_waiting_segment_stop_id?: string | null;
  stop_waiting_geofence_skip_reason?: string | null;
  stop_waiting_geofence_open_ms?: number | null;
};

/**
 * P0 #2: successful Arrived always starts exactly one pickup waiting instance.
 * Radius may still be reported for UI / paid-charge enforcement in tick,
 * but pickup_waiting_started_at must not remain NULL after Arrived.
 */
async function tryStartPickupWaiting(
  supabase: ReturnType<typeof createClient>,
  ctx: {
    tripId: string;
    trip: {
      arrived_at?: string | null;
      pickup_arrived_at?: string | null;
      pickup_waiting_started_at?: string | null;
      service_area_id?: string | null;
      driver_id?: string | null;
      scheduled_at?: string | null;
      is_scheduled?: boolean | null;
    };
    pickupStop: { id: string; arrived_at?: string | null; waiting_started_at?: string | null } | null | undefined;
    pickupLat: number | null;
    pickupLng: number | null;
    driverLat: number | undefined;
    driverLng: number | undefined;
    now: string;
    perf?: StopWorkflowLifecyclePerfClock | null;
    /**
     * #114 Tier 2: dispatch/stop waiting settings started by the caller before the
     * Arrived writes (independent read-only SA config). Cold-start path awaits it
     * instead of issuing a second sequential fetch.
     */
    settingsPromise?: Promise<DispatchWaitingSettings> | null;
  },
): Promise<PickupWaitingStartResult> {
  const { tripId, trip, pickupStop, pickupLat, pickupLng, driverLat, driverLng, now, perf } = ctx;

  if (trip.pickup_waiting_started_at) {
    perf?.mark("waiting_existing_state_end");
    const radiusSettings = await fetchDispatchWaitingSettings(
      supabase,
      trip.service_area_id ?? null,
    );
    const radius = resolveWaitingRadius('pickup', radiusSettings, tripId);
    let distanceM: number | null = null;
    if (trip.driver_id && pickupLat != null && pickupLng != null) {
      perf?.mark("waiting_geofence_start");
      const clock = await syncWaitingGeofenceClock(supabase, {
        tripId,
        driverId: trip.driver_id,
        locationType: 'pickup',
        target: {
          lat: pickupLat,
          lng: pickupLng,
          radiusMeters: resolveEffectiveWaitingRadiusMeters(radius.meters, radius.enabled),
          radiusEnabled: radius.enabled,
        },
        bodyLat: driverLat ?? null,
        bodyLng: driverLng ?? null,
        nowIso: now,
        eligibleFromMs: eligibleFromMsForPickupTrip(trip),
      });
      perf?.mark("waiting_geofence_end");
      distanceM = clock.distanceMeters ?? null;
      if (clock.awaitingScheduledPickup) {
        return {
          started: true,
          waiting_status: 'awaiting_scheduled_pickup',
          allowed_radius_meters: radius.meters,
          distance_meters: distanceM,
          startedAt: trip.pickup_waiting_started_at,
          tripRow: null,
        };
      }
    }
    const outsideExisting =
      radius.enabled &&
      distanceM != null &&
      radius.meters != null &&
      distanceM > radius.meters;
    return {
      started: true,
      waiting_status: outsideExisting ? 'blocked_outside_radius' : 'free_waiting',
      allowed_radius_meters: radius.meters,
      distance_meters: distanceM,
      startedAt: trip.pickup_waiting_started_at,
      tripRow: null,
    };
  }

  perf?.mark("waiting_config_start");
  const settings = await (ctx.settingsPromise ??
    fetchDispatchWaitingSettings(supabase, trip.service_area_id ?? null));
  perf?.mark("waiting_config_end");
  const radius = resolveWaitingRadius('pickup', settings, tripId);
  const radiusEnabled = radius.enabled;
  const radiusMeters = radius.meters;

  console.log('[stop-workflow] WAITING_RADIUS_ADMIN_CONFIG_LOADED', {
    trip_id: tripId,
    scope: 'pickup',
    service_area_id: trip.service_area_id ?? null,
    pickup_radius_enabled: radiusEnabled,
    pickup_radius_meters: radiusMeters,
    source: radius.source,
  });

  let outsideRadius = false;
  let distanceM: number | null = null;
  let allowedRadius: number | null = radiusMeters;

  // Sync radius check — reuse preloaded settings (no second SA config fetch).
  if (radiusEnabled) {
    console.log('[stop-workflow] WAITING_RADIUS_CHECK_STARTED', {
      trip_id: tripId,
      scope: 'pickup',
      driver_lat: driverLat ?? null,
      driver_lng: driverLng ?? null,
    });
    const check = await checkPickupArrivalRadius(
      supabase,
      trip.service_area_id ?? null,
      pickupLat,
      pickupLng,
      driverLat,
      driverLng,
      tripId,
      settings,
    );
    if (!check.ok) {
      outsideRadius = true;
      distanceM =
        check.current_distance_meters >= 0 ? check.current_distance_meters : null;
      allowedRadius = check.required_radius_meters;
      console.log('[stop-workflow] WAITING_RADIUS_CHECK_OUTSIDE', {
        trip_id: tripId,
        scope: 'pickup',
        distance_meters: distanceM,
        allowed_radius_meters: allowedRadius,
        note: 'waiting_still_starts_on_arrived',
      });
    } else {
      console.log('[stop-workflow] WAITING_RADIUS_CHECK_INSIDE', { trip_id: tripId, scope: 'pickup' });
    }
  } else {
    console.log('[stop-workflow] WAITING_RADIUS_CHECK_STARTED', {
      trip_id: tripId,
      scope: 'pickup',
      radius_enforced: false,
    });
  }

  const anchor = trip.arrived_at || pickupStop?.arrived_at || now;
  // Parallel: canonical waiting start + trusted GPS ladder (independent).
  perf?.mark("waiting_canonical_rpc_start");
  const trustedPromise: Promise<TrustedDriverLocation | null> =
    trip.driver_id && pickupLat != null && pickupLng != null
      ? resolveTrustedDriverLocation(supabase, trip.driver_id, Date.parse(now))
      : Promise.resolve(null);

  const [startResult, trusted] = await Promise.all([
    ensurePickupWaitingStarted(
      supabase,
      tripId,
      { ...trip, arrived_at: anchor },
      pickupStop,
      now,
    ),
    trustedPromise,
  ]);
  perf?.mark("waiting_canonical_rpc_end");

  if (!startResult.ok) {
    return {
      started: false,
      waiting_status: 'not_started',
      allowed_radius_meters: allowedRadius,
      distance_meters: distanceM,
      start_error: startResult.error,
    };
  }

  if (trip.driver_id && pickupLat != null && pickupLng != null) {
    perf?.mark("waiting_geofence_start");
    const clock = await syncWaitingGeofenceClock(supabase, {
      tripId,
      driverId: trip.driver_id,
      locationType: 'pickup',
      target: {
        lat: pickupLat,
        lng: pickupLng,
        radiusMeters: resolveEffectiveWaitingRadiusMeters(radiusMeters, radiusEnabled),
        radiusEnabled,
      },
      bodyLat: driverLat ?? null,
      bodyLng: driverLng ?? null,
      nowIso: now,
      trusted,
      trustedResolved: true,
      eligibleFromMs: eligibleFromMsForPickupTrip(trip),
    });
    perf?.mark("waiting_geofence_end");
    distanceM = clock.distanceMeters ?? distanceM;
    outsideRadius = !clock.inside && radiusEnabled && !clock.awaitingScheduledPickup;
    if (clock.awaitingScheduledPickup) {
      return {
        started: true,
        waiting_status: 'awaiting_scheduled_pickup',
        allowed_radius_meters: allowedRadius,
        distance_meters: distanceM,
        startedAt: startResult.startedAt ?? now,
        tripRow: startResult.tripRow ?? null,
      };
    }
    console.log('[stop-workflow] PICKUP_WAITING_GEOFENCE_SYNCED', {
      trip_id: tripId,
      status: clock.status,
      counted_seconds: clock.countedSeconds,
      used_source: clock.usedSource,
      trusted_overrides_body: clock.trustedOverridesBody,
    });
  }

  return {
    started: true,
    // Session exists; eligible accumulation stays geofenced. Outside → blocked
    // so Driver/Customer pause free/chargeable clocks (money already segment-based).
    waiting_status: outsideRadius ? 'blocked_outside_radius' : 'free_waiting',
    allowed_radius_meters: allowedRadius,
    distance_meters: distanceM,
    startedAt: startResult.startedAt,
    tripRow: startResult.tripRow,
  };
}

/** Start stop waiting session on Arrived; radius only gates money segments. */
async function tryStartStopWaiting(
  supabase: ReturnType<typeof createClient>,
  trip: { id: string; service_area_id?: string | null; driver_id?: string | null },
  stop: TripStopRow,
  driverLat: number | undefined,
  driverLng: number | undefined,
  perf?: StopWorkflowLifecyclePerfClock | null,
): Promise<StopWaitingStartResult> {
  if (stop.waiting_charge_active && stop.waiting_started_at) {
    // Keep session; refresh geofence clock for pause/resume.
    let segmentCreated = false;
    let segmentId: string | null = null;
    let skipReason: string | null = "skipped_no_coords";
    let geofenceOpenMs: number | null = null;
    let distanceM: number | null = null;
    let allowedRadius: number | null = null;
    if (stop.lat != null && stop.lng != null && trip.driver_id) {
      const settings = await fetchDispatchWaitingSettings(supabase, trip.service_area_id ?? null);
      const radius = resolveWaitingRadius('stop', settings, trip.id);
      allowedRadius = radius.meters;
      const geofenceStarted = Date.now();
      const clock = await syncWaitingGeofenceClock(supabase, {
        tripId: trip.id,
        driverId: trip.driver_id,
        locationType: 'stop',
        stopId: stop.id,
        stopIndex: stop.stop_index ?? null,
        target: {
          lat: stop.lat,
          lng: stop.lng,
          radiusMeters: resolveEffectiveWaitingRadiusMeters(radius.meters, radius.enabled),
          radiusEnabled: radius.enabled,
        },
        bodyLat: driverLat ?? null,
        bodyLng: driverLng ?? null,
      });
      geofenceOpenMs = Math.max(0, Date.now() - geofenceStarted);
      distanceM = clock.distanceMeters;
      segmentCreated = clock.segmentOpened;
      segmentId = clock.segmentId;
      skipReason = clock.skipReason;
      console.log('[stop-workflow] STOP_WAITING_GEOFENCE_SYNCED', {
        trip_id: trip.id,
        stop_id: stop.id,
        status: clock.status,
        counted_seconds: clock.countedSeconds,
        used_source: clock.usedSource,
        trusted_overrides_body: clock.trustedOverridesBody,
        segment_opened: clock.segmentOpened,
        segment_id: clock.segmentId,
        skip_reason: clock.skipReason,
        distance_meters: clock.distanceMeters,
        note: clock.segmentOpened
          ? 'in_radius_segment_open'
          : 'money_fail_closed_no_chargeable_segment',
        path: 'idempotent_refresh',
      });
    }
    return {
      started: false,
      waiting_status: 'free_waiting',
      graceSeconds: 0,
      allowed_radius_meters: allowedRadius,
      distance_meters: distanceM,
      stop_waiting_segment_created: segmentCreated,
      stop_waiting_segment_id: segmentId,
      stop_waiting_segment_stop_id: stop.id,
      stop_waiting_geofence_skip_reason: skipReason,
      stop_waiting_geofence_open_ms: geofenceOpenMs,
    };
  }

  perf?.mark("waiting_config_start");
  const settings = await fetchDispatchWaitingSettings(supabase, trip.service_area_id ?? null);
  perf?.mark("waiting_config_end");
  const radius = resolveWaitingRadius('stop', settings, trip.id);
  const radiusEnabled = radius.enabled;
  const radiusMeters = radius.meters;
  console.log('[stop-workflow] WAITING_RADIUS_ADMIN_CONFIG_LOADED', {
    trip_id: trip.id,
    scope: 'stop',
    stop_id: stop.id,
    service_area_id: trip.service_area_id ?? null,
    stop_radius_enabled: radiusEnabled,
    stop_radius_meters: radiusMeters,
    source: radius.source,
  });

  console.log('[stop-workflow] WAITING_RADIUS_CHECK_STARTED', {
    trip_id: trip.id,
    scope: 'stop',
    stop_id: stop.id,
    driver_lat: driverLat ?? null,
    driver_lng: driverLng ?? null,
    note: 'workflow_flexible_radius_money_only',
  });

  // Parallel: stop waiting start + trusted GPS (independent).
  perf?.mark("waiting_canonical_rpc_start");
  const trustedPromise: Promise<TrustedDriverLocation | null> =
    trip.driver_id && stop.lat != null && stop.lng != null
      ? resolveTrustedDriverLocation(supabase, trip.driver_id, Date.now())
      : Promise.resolve(null);

  const [waitingStart, trusted] = await Promise.all([
    startStopWaitingOnArrive(supabase, trip, stop, settings),
    trustedPromise,
  ]);
  perf?.mark("waiting_canonical_rpc_end");

  let distanceM: number | null = null;
  let allowedRadius: number | null = radiusMeters;
  let segmentCreated = false;
  let segmentId: string | null = null;
  let skipReason: string | null = "skipped_no_coords";
  let geofenceOpenMs: number | null = null;
  if (stop.lat != null && stop.lng != null && trip.driver_id) {
    perf?.mark("waiting_geofence_start");
    const geofenceStarted = Date.now();
    const clock = await syncWaitingGeofenceClock(supabase, {
      tripId: trip.id,
      driverId: trip.driver_id,
      locationType: 'stop',
      stopId: stop.id,
      stopIndex: stop.stop_index ?? null,
      target: {
        lat: stop.lat,
        lng: stop.lng,
        radiusMeters: resolveEffectiveWaitingRadiusMeters(radiusMeters, radiusEnabled),
        radiusEnabled,
      },
      bodyLat: driverLat ?? null,
      bodyLng: driverLng ?? null,
      trusted,
      trustedResolved: true,
    });
    geofenceOpenMs = Math.max(0, Date.now() - geofenceStarted);
    perf?.mark("waiting_geofence_end");
    distanceM = clock.distanceMeters;
    allowedRadius = radiusMeters;
    segmentCreated = clock.segmentOpened;
    segmentId = clock.segmentId;
    skipReason = clock.skipReason;
    console.log('[stop-workflow] STOP_WAITING_GEOFENCE_SYNCED', {
      trip_id: trip.id,
      stop_id: stop.id,
      status: clock.status,
      counted_seconds: clock.countedSeconds,
      used_source: clock.usedSource,
      trusted_overrides_body: clock.trustedOverridesBody,
      segment_opened: clock.segmentOpened,
      segment_id: clock.segmentId,
      skip_reason: clock.skipReason,
      distance_meters: clock.distanceMeters,
      note: clock.segmentOpened
        ? 'in_radius_segment_open'
        : 'money_fail_closed_no_chargeable_segment',
    });
  }

  return {
    started: waitingStart.started,
    waiting_status: waitingStart.started ? 'free_waiting' : 'not_started',
    graceSeconds: waitingStart.graceSeconds,
    allowed_radius_meters: allowedRadius,
    distance_meters: distanceM,
    stop_waiting_segment_created: segmentCreated,
    stop_waiting_segment_id: segmentId,
    stop_waiting_segment_stop_id: stop.id,
    stop_waiting_geofence_skip_reason: skipReason,
    stop_waiting_geofence_open_ms: geofenceOpenMs,
  };
}

/** Admin SSOT: dispatch_settings.pickup_radius_meters (+ pickup_radius_enabled). */
async function checkPickupArrivalRadius(
  supabase: ReturnType<typeof createClient>,
  serviceAreaId: string | null,
  pickupLat: number | null | undefined,
  pickupLng: number | null | undefined,
  driverLat: number | undefined,
  driverLng: number | undefined,
  tripId?: string,
  preloadedSettings?: DispatchWaitingSettings | null,
): Promise<StopRadiusCheckResult> {
  const settings =
    preloadedSettings ??
    (await fetchDispatchWaitingSettings(supabase, serviceAreaId));
  const radius = resolveWaitingRadius('pickup', settings, tripId);
  const radiusEnabled = radius.enabled;
  const radiusMeters = radius.meters;

  if (!radiusEnabled || radiusMeters == null) {
    return { ok: true };
  }

  if (pickupLat == null || pickupLng == null) {
    return { ok: true };
  }

  if (typeof driverLat !== 'number' || typeof driverLng !== 'number') {
    return {
      ok: false,
      current_distance_meters: -1,
      required_radius_meters: radiusMeters,
    };
  }

  const distance = haversineMeters(driverLat, driverLng, pickupLat, pickupLng);
  if (distance > radiusMeters) {
    return {
      ok: false,
      current_distance_meters: Math.round(distance),
      required_radius_meters: radiusMeters,
    };
  }

  return { ok: true };
}

async function writeTripAudit(
  supabase: ReturnType<typeof createClient>,
  row: {
    trip_id: string;
    driver_id: string;
    event_type: string;
    details?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await supabase.from('audit_logs').insert({
      trip_id: row.trip_id,
      driver_id: row.driver_id,
      event_type: row.event_type,
      details: row.details ?? {},
      created_at: new Date().toISOString(),
    });
  } catch (e) {
    console.warn('[stop-workflow] audit_logs insert failed:', row.event_type, e);
  }
}

async function writeFareAudit(
  supabase: ReturnType<typeof createClient>,
  row: {
    trip_id: string;
    event_type: string;
    adjustment_pence?: number;
    metadata?: Record<string, unknown>;
  },
): Promise<void> {
  try {
    await supabase.from('fare_audit_logs').insert({
      trip_id: row.trip_id,
      event_type: row.event_type,
      adjustment_pence: row.adjustment_pence ?? null,
      metadata: row.metadata ?? {},
      created_at: new Date().toISOString(),
    });
  } catch (e) {
    console.warn('[stop-workflow] fare_audit_logs insert failed:', row.event_type, e);
  }
}

/** Card trips must capture via finalize-trip-and-capture — never mark captured without provider capture. */
async function invokeFinalizeTripCapture(
  supabaseUrl: string,
  serviceRoleKey: string,
  tripId: string,
  tipPence: number,
): Promise<{ ok: boolean; error?: string; body?: Record<string, unknown> }> {
  // #110 P4B: same-isolate first (tips-disabled / non-tip-window complete) so
  // trigger→capture claim avoids a second Edge cold-start. HTTP remains fallback.
  const admin = createClient(supabaseUrl, serviceRoleKey, {
    auth: { persistSession: false },
  });
  const result = await finalizeTipWindowCaptureImmediate({
    supabase: admin,
    supabaseUrl,
    serviceRoleKey,
    tripId,
    tipPence,
    source: "stop-workflow:complete_trip",
    allowOpenTipWindow: false,
  });
  // Preserve shared HTTP retry helper reference for locks / BOOT_ERROR recovery path.
  if (!result.ok && String(result.httpStatus ?? 0) >= 500) {
    const retry = await invokeFinalizeTripCaptureWithRetry({
      supabaseUrl,
      serviceRoleKey,
      tripId,
      tipPence,
      source: "stop-workflow:complete_trip",
    });
    return { ok: retry.ok, error: retry.error, body: retry.body };
  }
  return {
    ok: result.ok,
    error: result.error,
    body: result.body,
  };
}

async function fetchDispatchWaitingSettings(
  supabase: ReturnType<typeof createClient>,
  serviceAreaId: string | null,
): Promise<DispatchWaitingSettings> {
  const dispatchCols =
    'enable_stop_waiting_charge, stop_radius_enabled, stop_radius_meters, stop_waiting_charge_interval_seconds, stop_waiting_grace_period_seconds, stop_waiting_rate_pence_per_minute, stop_waiting_max_minutes, pickup_radius_enabled, pickup_radius_meters';
  const stopWaitingCols =
    'stop_radius_enabled, stop_radius_meters, stop_waiting_charge_interval_seconds, stop_waiting_grace_period_seconds, stop_waiting_rate_pence_per_minute, stop_waiting_max_minutes';

  let settings: DispatchWaitingSettings | null = null;
  let stopWaitingRow: Record<string, unknown> | null = null;

  if (serviceAreaId) {
    // Independent SA-scoped reads — parallelize.
    const [dispatchRes, stopWaitingRes] = await Promise.all([
      supabase
        .from('dispatch_settings')
        .select(dispatchCols)
        .eq('service_area_id', serviceAreaId)
        .maybeSingle(),
      supabase
        .from('stop_waiting_settings')
        .select(stopWaitingCols)
        .eq('service_area_id', serviceAreaId)
        .maybeSingle(),
    ]);
    if (dispatchRes.data) settings = dispatchRes.data as DispatchWaitingSettings;
    if (stopWaitingRes.data) stopWaitingRow = stopWaitingRes.data as Record<string, unknown>;
  } else {
    const { data } = await supabase
      .from('dispatch_settings')
      .select(dispatchCols)
      .is('service_area_id', null)
      .maybeSingle();
    if (data) settings = data as DispatchWaitingSettings;
  }

  const merged: DispatchWaitingSettings = { ...(settings ?? {}) };

  if (stopWaitingRow) {
    if (typeof stopWaitingRow.stop_radius_meters === 'number') {
      merged.stop_radius_meters = stopWaitingRow.stop_radius_meters;
      merged._stop_radius_source = 'stop_waiting_settings';
    }
    if (typeof stopWaitingRow.stop_radius_enabled === 'boolean') {
      merged.stop_radius_enabled = stopWaitingRow.stop_radius_enabled;
    }
    if (typeof stopWaitingRow.stop_waiting_charge_interval_seconds === 'number') {
      merged.stop_waiting_charge_interval_seconds = stopWaitingRow.stop_waiting_charge_interval_seconds;
    }
    if (typeof stopWaitingRow.stop_waiting_grace_period_seconds === 'number') {
      merged.stop_waiting_grace_period_seconds = stopWaitingRow.stop_waiting_grace_period_seconds;
    }
    if (typeof stopWaitingRow.stop_waiting_rate_pence_per_minute === 'number') {
      merged.stop_waiting_rate_pence_per_minute = stopWaitingRow.stop_waiting_rate_pence_per_minute;
    }
    if (stopWaitingRow.stop_waiting_max_minutes != null) {
      merged.stop_waiting_max_minutes = stopWaitingRow.stop_waiting_max_minutes as number | null;
    }
  }

  if (!merged._stop_radius_source && typeof merged.stop_radius_meters === 'number') {
    merged._stop_radius_source = 'dispatch_settings';
  }

  return merged;
}

/** Aggregate stop waiting into trips fare columns (customer/driver/admin SSOT). */
async function updateTripTotalWaiting(
  supabase: ReturnType<typeof createClient>,
  tripId: string,
): Promise<number> {
  const { data: allStops } = await supabase
    .from('trip_stops')
    .select('waiting_total_amount_pence')
    .eq('trip_id', tripId);

  const total = (allStops ?? []).reduce(
    (sum: number, s: { waiting_total_amount_pence?: number | null }) =>
      sum + (s.waiting_total_amount_pence || 0),
    0,
  );

  await supabase
    .from('trips')
    .update({
      total_waiting_charge_pence: total,
      stop_waiting_charge_pence: total,
      stop_charge_total_pence: total,
    })
    .eq('id', tripId);
  return total;
}

async function syncTripDestinationFields(
  supabase: ReturnType<typeof createClient>,
  tripId: string,
  stop: TripStopRow | null | undefined,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (!stop) return;
  await updateTripSafe(supabase, tripId, {
    current_stop_index: stop.stop_index ?? null,
    current_destination_index: stop.stop_index ?? null,
    current_destination_type: stop.type,
    current_stop_id: stop.id,
    ...extra,
  });
}

async function isStopWaitingChargeEnabled(
  supabase: ReturnType<typeof createClient>,
  serviceAreaId: string | null,
): Promise<boolean> {
  const settings = await fetchDispatchWaitingSettings(supabase, serviceAreaId);
  return settings.enable_stop_waiting_charge !== false;
}

/**
 * Finalize stop waiting from counted in-radius seconds only (idempotent).
 * Prefers one transactional RPC (Phase 4); falls back to Edge sequential path.
 */
async function finalizeStopWaitingCharge(
  supabase: ReturnType<typeof createClient>,
  trip: { id: string; service_area_id?: string | null; driver_id?: string | null },
  stop: {
    id: string;
    stop_index?: number | null;
    lat?: number | null;
    lng?: number | null;
    arrived_at?: string | null;
    waiting_charge_active?: boolean | null;
    waiting_started_at?: string | null;
    waiting_stopped_at?: string | null;
    waiting_total_amount_pence?: number | null;
  },
  opts?: { driverLat?: number; driverLng?: number },
  perf?: StopWorkflowLifecyclePerfClock | null,
): Promise<{ chargePence: number; alreadyFinalized: boolean; countedSeconds: number }> {
  if (stop.waiting_stopped_at) {
    return {
      chargePence: stop.waiting_total_amount_pence || 0,
      alreadyFinalized: true,
      countedSeconds: 0,
    };
  }

  if (!stop.waiting_charge_active || !stop.waiting_started_at) {
    return { chargePence: 0, alreadyFinalized: false, countedSeconds: 0 };
  }

  if (trip.driver_id) {
    perf?.mark("waiting_canonical_rpc_start");
    const nowIso = new Date().toISOString();
    const { data: rpcData, error: rpcErr } = await supabase.rpc(
      "finalize_stop_waiting_charge",
      {
        p_trip_id: trip.id,
        p_stop_id: stop.id,
        p_driver_id: trip.driver_id,
        p_now: nowIso,
        p_body_lat: opts?.driverLat ?? null,
        p_body_lng: opts?.driverLng ?? null,
      },
    );
    perf?.mark("waiting_canonical_rpc_end");
    if (!rpcErr && rpcData && typeof rpcData === "object") {
      const row = rpcData as Record<string, unknown>;
      if (row.ok === true) {
        return {
          chargePence: typeof row.charge_pence === "number" ? row.charge_pence : 0,
          alreadyFinalized: row.already_finalized === true,
          countedSeconds: typeof row.counted_seconds === "number" ? row.counted_seconds : 0,
        };
      }
    }
    if (rpcErr) {
      console.warn("[stop-workflow] finalize_stop_waiting_charge RPC failed; Edge fallback", {
        trip_id: trip.id,
        stop_id: stop.id,
        message: rpcErr.message,
      });
    }
  }

  const config = await loadAdminWaitingConfig(supabase, trip.service_area_id ?? null);
  const gracePeriod = config.free_stop_waiting_seconds;
  const ratePPM = config.stop_waiting_rate_pence_per_minute;
  const maxMinutes = config.stop_waiting_max_minutes;
  const nowIso = new Date().toISOString();

  if (trip.driver_id && stop.lat != null && stop.lng != null) {
    perf?.mark("waiting_geofence_start");
    await syncWaitingGeofenceClock(supabase, {
      tripId: trip.id,
      driverId: trip.driver_id,
      locationType: 'stop',
      stopId: stop.id,
      stopIndex: stop.stop_index ?? null,
      target: {
        lat: stop.lat,
        lng: stop.lng,
        radiusMeters: resolveEffectiveWaitingRadiusMeters(
          config.stop_radius_meters,
          config.stop_radius_enabled,
        ),
        radiusEnabled: config.stop_radius_enabled,
      },
      bodyLat: opts?.driverLat ?? null,
      bodyLng: opts?.driverLng ?? null,
      nowIso,
    });
    perf?.mark("waiting_geofence_end");
  }

  const countedSeconds = await closeOpenWaitingSegments(supabase, {
    tripId: trip.id,
    locationType: 'stop',
    stopId: stop.id,
    nowIso,
  });

  const charged = computeStopChargeFromCountedSeconds({
    countedSeconds,
    freeWaitSeconds: gracePeriod,
    ratePencePerMinute: ratePPM,
    maxMinutes,
  });
  const totalPence = charged.charge_pence;

  console.log("STOP_WAITING_FINALIZE_COUNTED_SEGMENTS", {
    trip_id: trip.id,
    stop_id: stop.id,
    counted_in_radius_seconds: countedSeconds,
    free_stop_waiting_seconds: gracePeriod,
    paid_seconds: charged.paid_seconds,
    charge_pence: totalPence,
    note: 'charge_from_counted_segments_not_wall_time',
  });

  await supabase
    .from('trip_stops')
    .update({
      waiting_charge_active: false,
      waiting_stopped_at: nowIso,
      waiting_total_amount_pence: totalPence,
      waiting_total_seconds: countedSeconds,
      last_waiting_charge_update_at: nowIso,
    })
    .eq('id', stop.id);

  await updateTripTotalWaiting(supabase, trip.id);

  return { chargePence: totalPence, alreadyFinalized: false, countedSeconds };
}

/** Start stop waiting after driver taps Arrive at Stop (no GPS auto-start). */
async function startStopWaitingOnArrive(
  supabase: ReturnType<typeof createClient>,
  trip: { id: string; service_area_id?: string | null },
  stop: TripStopRow,
  preloadedSettings?: DispatchWaitingSettings | null,
): Promise<{ started: boolean; idempotent: boolean; graceSeconds: number }> {
  if (stop.type !== 'stop') {
    return { started: false, idempotent: true, graceSeconds: 0 };
  }
  if (stop.waiting_charge_active && stop.waiting_started_at) {
    return { started: false, idempotent: true, graceSeconds: 0 };
  }

  const settings =
    preloadedSettings ??
    (await fetchDispatchWaitingSettings(supabase, trip.service_area_id ?? null));
  if (settings.enable_stop_waiting_charge === false) {
    return { started: false, idempotent: true, graceSeconds: 0 };
  }

  // Grace from merged dispatch + stop_waiting_settings (already loaded for radius).
  // Do not re-fetch fare/dispatch/stop_waiting via loadAdminWaitingConfig here.
  const graceSeconds =
    typeof settings.stop_waiting_grace_period_seconds === 'number' &&
      Number.isFinite(settings.stop_waiting_grace_period_seconds)
      ? Math.max(0, Math.floor(settings.stop_waiting_grace_period_seconds))
      : 0;
  const now = new Date().toISOString();
  const stopArrivedAt = stop.arrived_at ?? now;

  await supabase
    .from('trip_stops')
    .update({
      waiting_charge_active: true,
      waiting_started_at: stopArrivedAt,
      waiting_stopped_at: null,
      waiting_total_amount_pence: 0,
      waiting_total_seconds: 0,
      last_waiting_charge_update_at: now,
    })
    .eq('id', stop.id);

  const { error: mirrorErr } = await updateTripSafe(supabase, trip.id, {
    stop_arrived_at: stopArrivedAt,
    stop_waiting_started_at: stopArrivedAt,
    stop_waiting_free_seconds: graceSeconds,
    stop_waiting_paid_started_at: null,
    stop_waiting_finalized_at: null,
    stop_waiting_status: 'free_waiting',
    stop_waiting_charge_amount: 0,
    current_stop_index: stop.stop_index ?? null,
  });
  if (mirrorErr) {
    console.error('[stop-workflow] STOP_WAITING_TRIP_MIRROR_UPDATE_FAILED', {
      trip_id: trip.id,
      stop_id: stop.id,
      stop_index: stop.stop_index ?? null,
      error: mirrorErr.message,
    });
  } else {
    console.log('[stop-workflow] STOP_WAITING_TRIP_MIRROR_UPDATED', {
      trip_id: trip.id,
      stop_id: stop.id,
      stop_index: stop.stop_index ?? null,
      stop_waiting_started_at: stopArrivedAt,
    });
  }

  return { started: true, idempotent: false, graceSeconds };
}

/** True when admin SSOT requires GPS radius before stop arrive/waiting. */
async function isStopRadiusEnforced(
  supabase: ReturnType<typeof createClient>,
  serviceAreaId: string | null,
): Promise<boolean> {
  const settings = await fetchDispatchWaitingSettings(supabase, serviceAreaId);
  return settings.stop_radius_enabled ?? true;
}

/**
 * Revert orphan stop waiting when driver is outside admin radius.
 * Clears arrived_at so driver must re-confirm inside radius.
 */
async function clearStaleStopWaitingOutsideRadius(
  supabase: ReturnType<typeof createClient>,
  tripId: string,
  stop: TripStopRow,
  reason: string,
): Promise<void> {
  const now = new Date().toISOString();
  console.log('[stop-workflow] STOP_WAITING_CLEARED_OUTSIDE_RADIUS', {
    trip_id: tripId,
    stop_id: stop.id,
    stop_index: stop.stop_index ?? null,
    reason,
  });

  await supabase
    .from('trip_stops')
    .update({
      arrived_at: null,
      waiting_charge_active: false,
      waiting_started_at: null,
      waiting_stopped_at: null,
      waiting_total_amount_pence: 0,
      waiting_total_seconds: 0,
      last_waiting_charge_update_at: null,
      updated_at: now,
    })
    .eq('id', stop.id);

  await updateTripSafe(supabase, tripId, {
    stop_arrived_at: null,
    stop_waiting_started_at: null,
    stop_waiting_paid_started_at: null,
    stop_waiting_finalized_at: null,
    stop_waiting_status: 'none',
    stop_waiting_charge_amount: 0,
    updated_at: now,
  });
}

Deno.serve(async (req) => {
  const elapsed = startRequestTimer();
  const requestId = createRequestId();
  // Batch O2 — cold/warm instance hint (observability only; no behaviour change).
  const coldStartHint = peekColdStartHint("stop-workflow");
  markEdgeInstanceWarm("stop-workflow");
  stopWorkflowRequestStartedAtMs = Date.now();
  stopWorkflowRequestTripId = null;
  stopWorkflowRequestAction = null;
  stopWorkflowRequestId = requestId;
  stopWorkflowColdStartHint = coldStartHint;
  stopWorkflowErrorLogged = false;
  stopWorkflowCompleteStagesMs = null;
  stopWorkflowCompleteDurationsMs = null;
  stopWorkflowCompletePerfId = null;
  console.log("[stop-workflow] Request received:", req.method, {
    cold_start_hint: coldStartHint,
  });

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return handleCORSPreflight();
  }

  // Rate limiting
  const clientIP = getClientIP(req);
  const rateLimitResult = checkRateLimit(clientIP, RATE_LIMIT_CONFIG);
  if (!rateLimitResult.allowed) {
    console.warn("[stop-workflow] Rate limit exceeded for IP:", clientIP);
    return rateLimitResponse(rateLimitResult);
  }

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    
    // Service role client for DB operations (bypasses RLS)
    const supabase = createClient(supabaseUrl, serviceRoleKey);
    
    // Auth header for user verification
    const authHeader = req.headers.get('Authorization');

    const body: WorkflowRequest = await req.json();
    const { trip_id, driver_id: requestedDriverId, action, driver_lat, driver_lng, cancel_reason } = body;
    const farConfirm = body.far_confirm === true;
    const locationAccuracyM =
      typeof body.location_accuracy_m === "number" && Number.isFinite(body.location_accuracy_m)
        ? body.location_accuracy_m
        : null;
    const locationTimestampIso =
      typeof body.location_timestamp === "string" && body.location_timestamp.trim()
        ? body.location_timestamp.trim()
        : null;
    const assertFarFromLocation = (
      kind: FarFromLocationKind,
      targetLat: number | null | undefined,
      targetLng: number | null | undefined,
    ) => {
      const gate = evaluateFarFromLocationGate({
        kind,
        driverLat: typeof driver_lat === "number" ? driver_lat : null,
        driverLng: typeof driver_lng === "number" ? driver_lng : null,
        targetLat,
        targetLng,
        farConfirm,
        locationAccuracyM,
        locationTimestampIso,
      });
      if (!gate.ok) {
        return errorResponse(
          gate.code,
          gate.message,
          409,
          {
            code: gate.code,
            error_code: gate.code,
            distance_metres: gate.distanceMeters,
            far_confirm_required: true,
          },
        );
      }
      return null;
    };
    const perfId = normalizeLifecyclePerfId(body.perf_id);
    const lifecycleActions = new Set([
      "arrive_pickup",
      "start_trip",
      "arrive_stop",
      "drive_to_next",
      "next_stop",
      "complete_trip",
    ]);
    const lifecyclePerf: StopWorkflowLifecyclePerfClock | null =
      lifecycleActions.has(action) ? createStopWorkflowLifecyclePerfClock(elapsed) : null;
    lifecyclePerf?.mark("edge_receive");

    /** Always attach fresh trip + stops so clients render backend truth only. */
    let completeTripStagesMs: Record<string, number> | null = null;
    let completeTripDurationsMs: Record<string, number | null> | null = null;
    let lifecycleStagesMs: Record<string, number> | null = null;
    let lifecycleDurationsMs: Record<string, number | null> | null = null;
    /** B4-0 / O4 — publish complete stages for success + error-path ops. */
    const publishCompleteTripO4 = (
      stagesClock: ReturnType<typeof createStageClock>,
      exitMark?: string,
    ) => {
      const flushed = flushCompleteTripO4Stages({
        completeStages: stagesClock.snapshot(),
        lifecycleStages: lifecyclePerf?.snapshot() ?? lifecycleStagesMs,
        exitMark,
        exitAtMs: exitMark ? elapsed() : undefined,
      });
      completeTripStagesMs = flushed.stages_ms;
      completeTripDurationsMs = flushed.complete_trip_durations_ms;
      stopWorkflowCompleteStagesMs = flushed.stages_ms;
      stopWorkflowCompleteDurationsMs = flushed.complete_trip_durations_ms;
      if (perfId) stopWorkflowCompletePerfId = perfId;
    };
    const respondOk = async (
      payload: Record<string, unknown>,
      opts?: { skipSnapshotRefresh?: boolean },
    ) => {
      const isCompleteTrip = action === "complete_trip";
      if (isCompleteTrip && completeTripStagesMs) {
        // Absolute mark from request start (elapsed), matching other stage clocks.
        completeTripStagesMs = {
          ...completeTripStagesMs,
          respond_ok_enter: elapsed(),
        };
        stopWorkflowCompleteStagesMs = completeTripStagesMs;
      }
      lifecyclePerf?.mark("response_build_start");
      const duration_ms = elapsed();
      let tripSnapshot: Record<string, unknown> | null = null;
      /** null = omit stops key (never synthesise [] — MK-261114-006). */
      let stopsSnapshot: unknown[] | null = null;
      const skipRefresh = Boolean(opts?.skipSnapshotRefresh && payload.trip);
      if (!skipRefresh) {
        try {
          const [{ data: tripRow }, { data: stopsRows, error: stopsErr }] =
            await Promise.all([
            supabase
              .from("trips")
              .select(
                "id, status, dispatch_status, arrived_at, pickup_arrived_at, started_at, completed_at, current_stop_index, current_stop_id, pickup_waiting_started_at, pickup_paid_waiting_started_at, pickup_waiting_charge_pence, pickup_waiting_admin_config, free_wait_expires_at, pickup_waiting_finalized_at, pickup_waiting_intervals_charged, stop_waiting_charge_pence, stop_charge_total_pence, final_fare_pence, final_customer_fare_pence, locked_base_fare_pence, driver_id, financial_model, payment_status, payment_method, updated_at",
              )
              .eq("id", trip_id)
              .maybeSingle(),
            supabase
              .from("trip_stops")
              .select("*")
              .eq("trip_id", trip_id)
              .order("stop_index", { ascending: true }),
          ]);
          tripSnapshot = (tripRow as Record<string, unknown> | null) ?? null;
          // Only attach stops when the query succeeded — a failed read must not
          // look like "customer removed every via" on the Driver (MK-261114-006).
          if (!stopsErr && Array.isArray(stopsRows)) {
            stopsSnapshot = stopsRows;
          }
        } catch (snapErr) {
          console.warn("[stop-workflow] failed to attach trip snapshot", snapErr);
        }
      } else {
        tripSnapshot = (payload.trip as Record<string, unknown>) ?? null;
        if (Array.isArray(payload.stops)) {
          stopsSnapshot = payload.stops as unknown[];
        } else {
          // Caller omitted stops on the fast path (start_trip / arrive_pickup).
          // Still attach real trip_stops — never emit synthetic [] which the
          // Driver treated as an authoritative via clear (MK-261114-006).
          try {
            const { data: stopsRows, error: stopsErr } = await supabase
              .from("trip_stops")
              .select("*")
              .eq("trip_id", trip_id)
              .order("stop_index", { ascending: true });
            if (!stopsErr && Array.isArray(stopsRows)) {
              stopsSnapshot = stopsRows;
            }
          } catch (stopsSnapErr) {
            console.warn(
              "[stop-workflow] failed to attach trip_stops on skipSnapshotRefresh",
              stopsSnapErr,
            );
          }
        }
      }
      lifecyclePerf?.mark("response_build_end");
      lifecyclePerf?.mark("edge_response");
      if (lifecyclePerf) {
        lifecycleStagesMs = lifecyclePerf.snapshot();
        lifecycleDurationsMs = lifecyclePerf.durations();
      }
      if (isCompleteTrip && completeTripStagesMs) {
        // B4-0 — merge lifecycle anchors + respond_ok_end before durations/emit.
        const flushed = flushCompleteTripO4Stages({
          completeStages: {
            ...completeTripStagesMs,
            respond_ok_end: elapsed(),
          },
          lifecycleStages: lifecycleStagesMs,
        });
        completeTripStagesMs = flushed.stages_ms;
        completeTripDurationsMs = flushed.complete_trip_durations_ms;
        stopWorkflowCompleteStagesMs = flushed.stages_ms;
        stopWorkflowCompleteDurationsMs = flushed.complete_trip_durations_ms;
        if (perfId) stopWorkflowCompletePerfId = perfId;
        // #110 — structured critical-path log (console only; no sync DB write).
        emitCriticalPathPerfLog({
          event: "critical_path_perf",
          source: "stop-workflow",
          workflow_action: action,
          request_id: requestId,
          correlation_id: perfId,
          trip_id,
          platform: "edge",
          runtime_version: null,
          ota_update_id: null,
          outcome: classifyPerfOutcome({ success: true }),
          total_ms: duration_ms,
          stages_ms: completeTripStagesMs,
          durations_ms: {
            ...(lifecycleDurationsMs ?? {}),
            ...completeTripDurationsMs,
          },
          parallel_groups: [
            "completion_writes:trip_stops+trips+commission+driver_region+queued_count",
            "response_snapshot:trip+trip_stops",
          ],
          notes: [
            "completed_at stamped at completion_writes; pending is awaited after tip/capture stamps",
            "tip_window columns skipped on settlement UPDATE when completion stamp verified (#110 P2)",
            "B4-0 O4: lifecycle anchors + respond_ok folded into complete_trip_stages_ms",
          ],
        });
      } else if (completeTripStagesMs) {
        completeTripDurationsMs = deriveCompleteTripDurations(completeTripStagesMs);
      }
      const stagesPayload = completeTripStagesMs ?? lifecycleStagesMs;
      // Batch O4 — always flag slow completes so stalls retain stage payloads in ops.
      const slowComplete =
        action === "complete_trip" && duration_ms >= 2000;
      logRequestDuration("stop-workflow", duration_ms, {
        request_id: requestId,
        action,
        trip_id,
        cold_start_hint: coldStartHint,
        ...(perfId ? { perf_id: perfId } : {}),
        ...(stagesPayload ? { stages_ms: stagesPayload } : {}),
        ...(lifecycleDurationsMs ? { lifecycle_durations_ms: lifecycleDurationsMs } : {}),
        ...(completeTripDurationsMs
          ? { complete_trip_durations_ms: completeTripDurationsMs }
          : {}),
        ...(slowComplete ? { slow_path: true } : {}),
      });
      finishEdgeRequestLog("stop-workflow", duration_ms, {
        request_id: requestId,
        action,
        trip_id,
        http_status: 200,
        success: true,
        cold_start_hint: coldStartHint,
        ...(perfId ? { perf_id: perfId } : {}),
        ...(stagesPayload ? { stages_ms: stagesPayload } : {}),
        ...(lifecycleDurationsMs ? { lifecycle_durations_ms: lifecycleDurationsMs } : {}),
        ...(completeTripDurationsMs
          ? { complete_trip_durations_ms: completeTripDurationsMs }
          : {}),
        ...(slowComplete ? { slow_path: true } : {}),
        ...(isCompleteTrip ? { complete_trip_outcome: "success" } : {}),
      });
      const responseBody: Record<string, unknown> = {
        ...payload,
        trip: payload.trip ?? tripSnapshot,
        cold_start_hint: coldStartHint,
        ...(perfId ? { perf_id: perfId } : {}),
        ...(completeTripStagesMs
          ? { complete_trip_stages_ms: completeTripStagesMs }
          : {}),
        ...(completeTripDurationsMs
          ? { complete_trip_durations_ms: completeTripDurationsMs }
          : {}),
        ...(lifecycleStagesMs
          ? { lifecycle_perf_stages_ms: lifecycleStagesMs }
          : {}),
        ...(lifecycleDurationsMs
          ? { lifecycle_perf_durations_ms: lifecycleDurationsMs }
          : {}),
      };
      // Prefer explicit payload.stops; else attach fetched snapshot. Omit the
      // key entirely when neither is available — never synthesise [] .
      if (Array.isArray(payload.stops)) {
        responseBody.stops = payload.stops;
      } else if (stopsSnapshot != null) {
        responseBody.stops = stopsSnapshot;
      }
      return successResponse(
        withDuration(responseBody, duration_ms, {
          source: "stop-workflow",
          requestId,
        }),
      );
    };

    stopWorkflowRequestAction = typeof action === "string" ? action : null;
    stopWorkflowRequestTripId = typeof trip_id === "string" ? trip_id : null;
    console.log("[stop-workflow] Action:", action, "Trip:", trip_id, "Driver:", requestedDriverId);
    if (action === "arrive_pickup") {
      console.log("[stop-workflow] ARRIVED_TRANSITION_REQUEST", {
        trip_id,
        driver_id: requestedDriverId,
      });
    }

    // Input validation
    const validationErrors: Record<string, string> = {};

    if (!trip_id) {
      validationErrors.trip_id = "trip_id is required";
    } else if (!isValidUUID(trip_id)) {
      validationErrors.trip_id = "trip_id must be a valid UUID";
    }

    if (!action) {
      validationErrors.action = "action is required";
    } else if (!isValidAction(action, VALID_ACTIONS)) {
      validationErrors.action = `action must be one of: ${VALID_ACTIONS.join(', ')}`;
    }

    if (Object.keys(validationErrors).length > 0) {
      console.log("[stop-workflow] Validation failed:", validationErrors);
      return validationErrorResponse(validationErrors);
    }

    // Caller identity is auth.getUser() via requireAuthenticatedUser.
    // Body driver_id is never an authorization source. No proven internal
    // service_role caller of stop-workflow exists, so a service-role bearer
    // without a driver user JWT is denied.
    lifecyclePerf?.mark("auth_start");
    if (!authHeader) {
      const missingAuthCaller = decideStopWorkflowCaller({
        hasAuthorizationHeader: false,
        userId: null,
        driverIdForUser: null,
        bodyDriverId: requestedDriverId,
      });
      return errorResponse(
        missingAuthCaller.ok ? "UNAUTHORIZED" : missingAuthCaller.code,
        missingAuthCaller.ok ? "Missing authorization header" : missingAuthCaller.message,
        missingAuthCaller.ok ? 401 : missingAuthCaller.status,
      );
    }

    // #110 P9 — split Auth API verify vs drivers.id resolve (revocation/disabled safe).
    lifecyclePerf?.mark("auth_get_user_start");
    const auth = await requireAuthenticatedUser(req, supabaseUrl, anonKey);
    lifecyclePerf?.mark("auth_get_user_end");
    if (!auth.ok) return auth.response;
    const verifiedUserId = auth.userId;

    // Section 6 optimisation: after authoritative JWT + revocation verify succeeds,
    // launch independent read-only drivers ∥ trips ∥ trip_stops queries in parallel.
    // Ownership & driver-role checks still gate BEFORE any trip/stop field is used or returned.
    lifecyclePerf?.mark("auth_driver_resolve_start");
    lifecyclePerf?.mark("reads_start");
    const driverReadPromise = supabase
      .from("drivers")
      .select("id, region_id, total_trips, regions(currency_code)")
      .eq("user_id", auth.userId)
      .maybeSingle();
    const tripReadPromise = supabase
      .from("trips")
      .select(
        "id, status, dispatch_status, dispatch_mode, service_area_id, vehicle_type_id, region_id, passenger_id, driver_id, confirmed_driver_id, previous_driver_id, pickup_address, dropoff_address, pickup_latitude, pickup_longitude, dropoff_latitude, dropoff_longitude, stops, total_stops, arrived_at, pickup_arrived_at, started_at, completed_at, cancelled_at, current_stop_index, current_stop_id, pickup_waiting_started_at, pickup_paid_waiting_started_at, pickup_waiting_charge_pence, pickup_waiting_admin_config, free_wait_expires_at, pickup_waiting_finalized_at, pickup_waiting_intervals_charged, stop_waiting_charge_pence, stop_charge_total_pence, stop_arrived_at, stop_waiting_started_at, final_fare_pence, final_customer_fare_pence, locked_base_fare_pence, financial_model, payment_status, payment_method, payment_provider, provider_order_id, payment_intent_id, payment_session_id, booking_source, corporate_account_id, tip_amount_pence, tip_pence, cash_authorized_at, scheduled_at, airport_charge_pence, driver_started_journey_to_pickup_at, special_instructions, stacked_trip_id, tip_window_expires_at, tip_window_closed_at, tip_window_status, capture_amount_pence, updated_at",
      )
      .eq("id", trip_id)
      .single();
    const stopsReadPromise = supabase
      .from("trip_stops")
      .select("*")
      .eq("trip_id", trip_id)
      .order("stop_index", { ascending: true });
    // Absorb early-exit rejections so unawaited speculative reads cannot crash the isolate.
    tripReadPromise.then(() => undefined, () => undefined);
    stopsReadPromise.then(() => undefined, () => undefined);

    const { data: driver } = await driverReadPromise;
    lifecyclePerf?.mark("auth_driver_resolve_end");
    const driverRowForUser = (driver as {
      id: string;
      region_id?: string | null;
      total_trips?: number | null;
      regions?: { currency_code?: string | null } | null;
    } | null) ?? null;
    const driverIdForUser = driverRowForUser?.id ?? null;

    const caller = decideStopWorkflowCaller({
      hasAuthorizationHeader: Boolean(authHeader),
      userId: verifiedUserId,
      driverIdForUser,
      bodyDriverId: requestedDriverId,
    });
    if (!caller.ok) {
      return errorResponse(caller.code, caller.message, caller.status);
    }
    const driver_id = caller.driverId;
    if (caller.ignoredBodyDriverId) {
      console.warn("[stop-workflow] SECURITY: ignored body driver_id spoof", {
        claimed: requestedDriverId,
        resolved: driver_id,
      });
    }

    console.log("[stop-workflow] Authorized driver:", driver_id);
    lifecyclePerf?.mark("auth_end");

    const { data: trip, error: tripError } = await tripReadPromise;

    if (tripError || !trip) {
      console.log("[stop-workflow] trip_not_found:", tripError);
      return errorResponse("trip_not_found", "Trip not found", 404);
    }

    // Ownership before any trip-status disclosure. Missing and unassigned
    // trips share trip_not_found so an unrelated driver cannot probe existence.
    // A pending/accepted offer remains a legitimate first-assignment claim.
    const assignedDriverId =
      trip.confirmed_driver_id ?? trip.driver_id ?? null;
    let claimOfferId: string | null = null;
    if (assignedDriverId !== driver_id) {
      const { data: offer } = await supabase
        .from("ride_offers")
        .select("id, status")
        .eq("trip_id", trip_id)
        .eq("driver_id", driver_id)
        .in("status", ["pending", "accepted"])
        .limit(1)
        .maybeSingle();
      const visibility = tripVisibleToDriver({
        tripExists: true,
        assignedDriverId,
        callerDriverId: driver_id,
        hasPendingOrAcceptedOffer: Boolean(offer),
      });
      if (!visibility.visible) {
        console.log("[stop-workflow] trip_not_found: caller not assigned");
        return errorResponse("trip_not_found", "Trip not found", 404);
      }
      claimOfferId = offer?.id ?? null;
    }

    if (isTripTerminalStatus(trip.status) && action !== "driver_cancel" && action !== "cancel_queued_stacked") {
      const s = normTripStatus(trip.status);
      const isCancelled = s.includes("cancelled") || s.includes("canceled") || s === "no_show";
      const errorCode = isCancelled ? "TRIP_CANCELLED" : "trip_terminal";
      console.log("[stop-workflow] trip_terminal:", trip_id, trip.status, action, "→", errorCode);
      return errorResponse(
        errorCode,
        isCancelled
          ? `Trip was cancelled (${trip.status}); action ${action} is not allowed`
          : `Trip is terminal (${trip.status}); action ${action} is not allowed`,
        409,
        { trip_status: trip.status },
      );
    }

    if (claimOfferId) {
      if (isTripTerminalStatus(trip.status)) {
        return errorResponse(
          "trip_terminal",
          `Trip is terminal (${trip.status}); offer is no longer valid`,
          409,
          { trip_status: trip.status },
        );
      }

      // Driver has a valid offer on a live trip — assign only when unassigned.
      // Never let a stale accepted offer overwrite a replacement driver (D3).
      console.log("[stop-workflow] Driver has active offer, assigning to trip");
      const { data: claimRows, error: claimErr } = await supabase
        .from("trips")
        .update({
          driver_id: driver_id,
          confirmed_driver_id: driver_id,
          status: 'accepted',
          updated_at: new Date().toISOString(),
        })
        .eq("id", trip_id)
        .is("confirmed_driver_id", null)
        .is("started_at", null)
        .not(
          "status",
          "in",
          "(completed,cancelled,canceled,customer_cancelled,expired,expired_no_driver,no_show,declined,in_progress)",
        )
        .select("id");

      if (claimErr) {
        console.error("[stop-workflow] offer-claim CAS failed:", claimErr);
        return errorResponse("CONFLICT", "Could not claim trip assignment", 409);
      }
      if (!claimRows?.length) {
        const stillMine =
          String(trip.confirmed_driver_id ?? "").trim() === String(driver_id).trim() ||
          String(trip.driver_id ?? "").trim() === String(driver_id).trim();
        if (!stillMine) {
          return errorResponse(
            "ASSIGNMENT_TAKEN",
            "This trip was assigned to another driver",
            409,
            { trip_status: trip.status },
          );
        }
      }

      trip.driver_id = driver_id;
      trip.confirmed_driver_id = driver_id;
      trip.status = 'accepted';

      // First assignment via stop-workflow claim — same Customer driver_assigned path as accept-offer.
      try {
        const finalize = await finalizeRideAssignmentSideEffects(supabase, {
          tripId: trip_id,
          offerId: claimOfferId,
          driverId: driver_id,
          source: "edge_stop_workflow_offer_claim",
          acceptedVia: "stop_workflow_offer_claim",
        });
        if (!finalize.ok) {
          console.warn("[stop-workflow] offer-claim finalize incomplete:", finalize);
        }
      } catch (finalizeErr) {
        console.warn("[stop-workflow] offer-claim finalize failed:", finalizeErr);
      }
    }

    // Driver cancel SSOT — no stop progression required
    if (action === "cancel_queued_stacked") {
      const result = await executeDriverQueuedStackedCancel(supabase, trip_id, driver_id);
      if (!result.ok) {
        return errorResponse(result.code, result.message, result.status);
      }
      return await respondOk({ success: true, action: result.action, ...result.detail });
    }

    if (action === "driver_cancel") {
      const result = await executeDriverTerminalCancel(supabase, {
        tripId: trip_id,
        driverId: driver_id,
        cancelReason: cancel_reason ?? "",
        rawStatus: String(trip.status ?? ""),
        trip: trip as Record<string, unknown>,
      });
      if (!result.ok) {
        return errorResponse(result.code, result.message, result.status);
      }
      return await respondOk({ success: true, action: result.action, ...result.detail });
    }

    // Await the stops read started with the trip SELECT (parallel preamble).
    lifecyclePerf?.mark("stops_await_start");
    let { data: stops, error: stopsError } = await stopsReadPromise;
    lifecyclePerf?.mark("reads_end");

    if (stopsError) {
      console.error("[stop-workflow] Error fetching stops:", stopsError);
      return errorResponse("FETCH_ERROR", "Failed to fetch stops", 500);
    }

    // Reconstruct missing / flattened trip_stops from authoritative trip vias.
    // Never treat empty workflow rows as proof the trip is single pickup→dropoff.
    // DB SSOT: ensure_trip_stops_for_assignment (includes trips.stops intermediates).
    if (
      needsTripStopsReconstruction({
        existingRows: stops,
        stopsJson: trip.stops,
      })
    ) {
      console.log("[stop-workflow] Reconstructing trip_stops from authoritative trip data", {
        trip_id,
        existing_count: stops?.length ?? 0,
        via_declarations: Array.isArray(trip.stops) ? trip.stops.length : 0,
      });

      const { error: ensureErr } = await supabase.rpc("ensure_trip_stops_for_assignment", {
        p_trip_id: trip_id,
      });
      if (ensureErr) {
        console.error("[stop-workflow] ensure_trip_stops_for_assignment failed:", ensureErr);
      }

      {
        const { data: ensuredStops, error: ensuredErr } = await supabase
          .from("trip_stops")
          .select("*")
          .eq("trip_id", trip_id)
          .order("stop_index", { ascending: true });
        if (ensuredErr) {
          console.error("[stop-workflow] Error re-fetching stops after ensure:", ensuredErr);
          return errorResponse("FETCH_ERROR", "Failed to fetch stops", 500);
        }
        stops = ensuredStops || [];
      }

      // Empty-only Edge fallback when RPC could not seed rows — still includes vias.
      if (!stops || stops.length === 0) {
        const stopsToCreate = buildAuthoritativeTripStopRows({
          id: trip_id,
          pickup_address: trip.pickup_address,
          pickup_latitude: trip.pickup_latitude,
          pickup_longitude: trip.pickup_longitude,
          dropoff_address: trip.dropoff_address,
          dropoff_latitude: trip.dropoff_latitude,
          dropoff_longitude: trip.dropoff_longitude,
          stops: trip.stops,
        });

        const { error: createError } = await supabase
          .from("trip_stops")
          .insert(stopsToCreate);

        if (createError) {
          console.error("[stop-workflow] Failed to reconstruct stops:", createError);
          return errorResponse("CREATE_STOPS_ERROR", "Failed to create missing stops", 500);
        }

        const { data: newStops, error: newStopsErr } = await supabase
          .from("trip_stops")
          .select("*")
          .eq("trip_id", trip_id)
          .order("stop_index", { ascending: true });
        if (newStopsErr) {
          console.error("[stop-workflow] Error fetching reconstructed stops:", newStopsErr);
          return errorResponse("FETCH_ERROR", "Failed to fetch stops", 500);
        }
        stops = newStops || [];
        console.log("[stop-workflow] Reconstructed", stops.length, "stops from authoritative trip data");
      }

      // Fail closed if vias remain on the trip but workflow is still flattened.
      if (
        needsTripStopsReconstruction({
          existingRows: stops,
          stopsJson: trip.stops,
        })
      ) {
        console.error("[stop-workflow] STOP_STOPS_STILL_FLATTENED", {
          trip_id,
          stops_count: stops?.length ?? 0,
          via_declarations: Array.isArray(trip.stops) ? trip.stops.length : 0,
        });
        return errorResponse(
          "CREATE_STOPS_ERROR",
          "Failed to reconstruct intermediate stops from authoritative trip data",
          500,
        );
      }
    }

    const now = new Date().toISOString();
    const currentIndex = trip.current_stop_index || 0;
    const currentStop = stops?.find(s => s.stop_index === currentIndex);

    console.log("[stop-workflow] Current index:", currentIndex, "Stops count:", stops?.length, "Current stop status:", currentStop?.status);
    lifecyclePerf?.mark("reads_end");

    // Backend safety: queued stacked rides cannot be progressed until promoted
    if (trip.status === 'queued') {
      logStackedPromotionSkipped({
        trip_id,
        driver_id,
        action,
        queued_trip_id: trip_id,
        reason: "queued_trip_cannot_progress_before_promotion",
      });
      return errorResponse(
        "invalid_status",
        "Queued stacked ride cannot start before current trip is fully completed",
        409
      );
    }

    if (
      isTripTerminalStatus(trip.status) &&
      action !== 'complete_trip' &&
      action !== 'driver_cancel' &&
      action !== 'cancel_queued_stacked'
    ) {
      console.log("[stop-workflow] trip_terminal:", trip_id, trip.status, action);
      return errorResponse(
        "trip_terminal",
        `Trip is terminal (${trip.status}); action ${action} is not allowed`,
        409,
        { trip_status: trip.status },
      );
    }

    const lifecycleAction = mapStopWorkflowActionToLifecycleAction(action);
    if (lifecycleAction) {
      const lifecycleStops: TripStopRecord[] = (stops ?? []).map((s) => ({
        stop_index: s.stop_index,
        type: s.type as TripStopRecord["type"],
        status: s.status as TripStopRecord["status"],
        arrived_at: s.arrived_at ?? null,
      }));
      const lifecycleCheck = validateTripActionTransition(
        lifecycleAction,
        {
          status: trip.status,
          started_at: trip.started_at ?? null,
          arrived_at: trip.arrived_at ?? null,
          completed_at: trip.completed_at ?? null,
          current_stop_index: trip.current_stop_index ?? null,
        },
        lifecycleStops,
      );
      if (!lifecycleCheck.allowed && !lifecycleCheck.idempotent) {
        console.log("[stop-workflow] LIFECYCLE_TRANSITION_BLOCKED", {
          trip_id,
          driver_id,
          action,
          current_state: lifecycleCheck.current_state,
          reason: lifecycleCheck.reason,
        });
        return errorResponse(
          "INVALID_LIFECYCLE_TRANSITION",
          lifecycleCheck.reason ?? "Action not allowed for current trip state",
          409,
          { current_state: lifecycleCheck.current_state },
        );
      }
    }

    // Handle actions
    switch (action) {
      case 'start_journey_to_pickup': {
        const nowIso = new Date().toISOString();
        const scheduledAt = trip.scheduled_at as string | null;
        const airportChargePence = Number(trip.airport_charge_pence ?? 0);
        const existingStartedAt = trip.driver_started_journey_to_pickup_at as string | null;

        if (!scheduledAt) {
          return errorResponse(
            "invalid_trip_type",
            "Start journey to pickup is only available for prebooked trips",
            409,
          );
        }

        if (airportChargePence <= 0) {
          return errorResponse(
            "invalid_trip_type",
            "Start journey to pickup is only available for airport trips",
            409,
          );
        }

        if (trip.arrived_at || ARRIVED_AT_PICKUP_STATUSES.has(String(trip.status || '').toLowerCase())) {
          return errorResponse(
            "invalid_status",
            "Cannot start journey after arriving at pickup",
            409,
          );
        }

        if (existingStartedAt) {
          console.log("[stop-workflow] DRIVER_STARTED_JOURNEY_TO_PICKUP", {
            trip_id,
            driver_id,
            idempotent: true,
            driver_started_journey_to_pickup_at: existingStartedAt,
          });
          return await respondOk({
            success: true,
            idempotent: true,
            action: 'start_journey_to_pickup',
            driver_started_journey_to_pickup_at: existingStartedAt,
          });
        }

        const { error: journeyUpdateError } = await updateTripSafe(supabase, trip_id, {
          driver_started_journey_to_pickup_at: nowIso,
          updated_at: nowIso,
        });

        if (journeyUpdateError) {
          console.error("[stop-workflow] start_journey_to_pickup failed:", journeyUpdateError);
          return errorResponse("rpc_error", "Failed to record journey start", 500, journeyUpdateError);
        }

        console.log("[stop-workflow] DRIVER_STARTED_JOURNEY_TO_PICKUP", {
          trip_id,
          driver_id,
          driver_started_journey_to_pickup_at: nowIso,
        });
        console.log("[stop-workflow] AIRPORT_PROTECTION_ACTIVATED", {
          trip_id,
          driver_id,
          airport_charge_pence: airportChargePence,
          scheduled_at: scheduledAt,
        });

        return await respondOk({
          success: true,
          action: 'start_journey_to_pickup',
          driver_started_journey_to_pickup_at: nowIso,
        });
      }

      case 'arrive_pickup': {
        lifecyclePerf?.mark("validation_start");
        const pickupStop = stops?.find(s => s.stop_index === 0);

        if (!pickupStop) {
          return errorResponse("NO_PICKUP", "Pickup stop not found", 400);
        }

        const tripAlreadyArrived = ARRIVED_AT_PICKUP_STATUSES.has(
          String(trip.status || '').toLowerCase()
        );
        // Multi-stop bookings may pre-set pickup status=current without arrived_at.
        // Arrival is recorded only when arrived_at is set (not status alone).
        const stopAlreadyArrived = !!pickupStop.arrived_at;

        const pickupLat = pickupStop.lat ?? trip.pickup_latitude ?? null;
        const pickupLng = pickupStop.lng ?? trip.pickup_longitude ?? null;
        const pickupDriverLat = typeof driver_lat === 'number' ? driver_lat : undefined;
        const pickupDriverLng = typeof driver_lng === 'number' ? driver_lng : undefined;

        if (!(stopAlreadyArrived && tripAlreadyArrived)) {
          const farPickup = assertFarFromLocation("pickup", pickupLat, pickupLng);
          if (farPickup) return farPickup;
        }

        // Idempotent: stop and trip both reflect arrival — ensure waiting started once
        if (stopAlreadyArrived && tripAlreadyArrived) {
          const waitingResult = await tryStartPickupWaiting(supabase, {
            tripId: trip_id,
            trip,
            pickupStop,
            pickupLat,
            pickupLng,
            driverLat: pickupDriverLat,
            driverLng: pickupDriverLng,
            now,
          });
          if (waitingResult.start_error) {
            return errorResponse(
              "PICKUP_WAITING_START_FAILED",
              waitingResult.start_error,
              500,
            );
          }
          // B5: skip redundant confirm SELECT when waiting stamp already proven.
          const b5SkipConfirm = shouldSkipPostWaitingTripSelect({
            b5Enabled: isArrivePickupB5Enabled(),
            waitingStartedAt: waitingResult.startedAt,
            tripWaitingStartedAt: trip.pickup_waiting_started_at,
          });
          let syncedTrip: Record<string, unknown> | null = null;
          if (!b5SkipConfirm) {
            const { data } = await supabase
              .from("trips")
              .select(ARRIVE_WAITING_TRIP_SELECT)
              .eq("id", trip_id)
              .single();
            syncedTrip = (data as Record<string, unknown> | null) ?? null;
          }
          const billingTrip = mergeTripWaitingCtx(
            {
              ...trip,
              pickup_waiting_started_at:
                waitingResult.startedAt ?? trip.pickup_waiting_started_at ?? null,
            },
            (syncedTrip as TripWaitingBillingCtx | null) ??
              waitingResult.tripRow ??
              null,
          );
          if (!billingTrip.pickup_waiting_started_at) {
            return errorResponse(
              "PICKUP_WAITING_START_FAILED",
              "pickup_waiting_started_at missing after Arrived",
              500,
            );
          }
          console.log("[stop-workflow] ARRIVED_RPC_RESPONSE", {
            trip_id,
            idempotent: true,
            trip_status: trip.status,
            waiting_started: waitingResult.started,
            waiting_status: waitingResult.waiting_status,
            pickup_waiting_started_at: billingTrip.pickup_waiting_started_at ?? null,
            b5_skip_confirm_select: b5SkipConfirm,
          });
          return await respondOk(await enrichArrivalWaitingSnapshot(supabase, {
            success: true,
            idempotent: true,
            action: 'arrive_pickup',
            arrival_status: 'arrived',
            waiting_started: waitingResult.started,
            waiting_status: waitingResult.waiting_status,
            allowed_radius_meters: waitingResult.allowed_radius_meters ?? null,
            distance_meters: waitingResult.distance_meters ?? null,
            trip: syncedTrip ?? {
              id: trip_id,
              status: trip.status,
              arrived_at: trip.arrived_at,
              pickup_waiting_started_at: billingTrip.pickup_waiting_started_at,
              financial_model: trip.financial_model,
            },
            stops: stops ?? [],
          }, waitingResult, { scope: 'pickup', trip: billingTrip, trip_id }), {
            skipSnapshotRefresh: true,
          });
        }

        // Stop arrived but trip still pre-pickup — sync trip arrival (partial prior write)
        if (stopAlreadyArrived && !tripAlreadyArrived) {
          const arrivedAnchor = trip.arrived_at || pickupStop.arrived_at || now;
          const { error: syncTripError } = await updateTripSafe(supabase, trip_id, {
            status: CANONICAL_ARRIVED_STATUS,
            arrived_at: arrivedAnchor,
            pickup_arrived_at: arrivedAnchor,
            updated_at: now,
          });

          if (syncTripError) {
            console.error("[stop-workflow] ARRIVED_RPC_ERROR sync trip:", syncTripError);
            return errorResponse("rpc_error", "Failed to sync trip arrival status", 500, syncTripError);
          }

          console.log("[stop-workflow] ARRIVAL_MARKED_PICKUP_SUCCESS", {
            trip_id,
            driver_id,
            idempotent: true,
            synced_trip_status: true,
          });

          const waitingResult = await tryStartPickupWaiting(supabase, {
            tripId: trip_id,
            trip: { ...trip, arrived_at: arrivedAnchor, status: CANONICAL_ARRIVED_STATUS },
            pickupStop,
            pickupLat,
            pickupLng,
            driverLat: pickupDriverLat,
            driverLng: pickupDriverLng,
            now,
          });
          if (waitingResult.start_error) {
            return errorResponse(
              "PICKUP_WAITING_START_FAILED",
              waitingResult.start_error,
              500,
            );
          }

          const b5SkipConfirmSync = shouldSkipPostWaitingTripSelect({
            b5Enabled: isArrivePickupB5Enabled(),
            waitingStartedAt: waitingResult.startedAt,
            tripWaitingStartedAt: trip.pickup_waiting_started_at,
          });
          let syncedTrip: Record<string, unknown> | null = null;
          if (!b5SkipConfirmSync) {
            const { data } = await supabase
              .from("trips")
              .select(ARRIVE_WAITING_TRIP_SELECT)
              .eq("id", trip_id)
              .single();
            syncedTrip = (data as Record<string, unknown> | null) ?? null;
          }
          const billingTrip = mergeTripWaitingCtx(
            {
              ...trip,
              arrived_at: arrivedAnchor,
              pickup_arrived_at: arrivedAnchor,
              pickup_waiting_started_at:
                waitingResult.startedAt ?? trip.pickup_waiting_started_at ?? null,
            },
            (syncedTrip as TripWaitingBillingCtx | null) ??
              waitingResult.tripRow ??
              null,
          );
          if (!billingTrip.pickup_waiting_started_at) {
            return errorResponse(
              "PICKUP_WAITING_START_FAILED",
              "pickup_waiting_started_at missing after Arrived",
              500,
            );
          }

          console.log("[stop-workflow] ARRIVED_RPC_RESPONSE", {
            trip_id,
            idempotent: true,
            synced_trip_status: true,
            waiting_started: waitingResult.started,
            waiting_status: waitingResult.waiting_status,
            pickup_waiting_started_at: billingTrip.pickup_waiting_started_at ?? null,
            b5_skip_confirm_select: b5SkipConfirmSync,
          });
          return await respondOk(await enrichArrivalWaitingSnapshot(supabase, {
            success: true,
            idempotent: true,
            action: 'arrive_pickup',
            arrival_status: 'arrived',
            waiting_started: waitingResult.started,
            waiting_status: waitingResult.waiting_status,
            allowed_radius_meters: waitingResult.allowed_radius_meters ?? null,
            distance_meters: waitingResult.distance_meters ?? null,
            trip: syncedTrip ?? {
              id: trip_id,
              status: CANONICAL_ARRIVED_STATUS,
              arrived_at: arrivedAnchor,
              pickup_arrived_at: arrivedAnchor,
              pickup_waiting_started_at: billingTrip.pickup_waiting_started_at,
              financial_model: trip.financial_model,
            },
            stops: stops ?? [],
          }, waitingResult, { scope: 'pickup', trip: billingTrip, trip_id }), {
            skipSnapshotRefresh: true,
          });
        }

        if (trip.started_at || trip.status === 'in_progress') {
          return errorResponse(
            "INVALID_STATUS",
            "Trip already started; cannot mark arrived at pickup",
            409
          );
        }

        if (
          !CAN_ARRIVE_FROM_STATUSES.has(String(trip.status || '').toLowerCase()) &&
          !tripAlreadyArrived
        ) {
          console.log("[stop-workflow] ARRIVED_RPC_ERROR invalid status:", trip.status);
          return errorResponse(
            "INVALID_STATUS",
            `Cannot arrive at pickup from status: ${trip.status}`,
            409
          );
        }

        lifecyclePerf?.mark("validation_end");
        lifecyclePerf?.mark("canonical_mutation_start");
        // #114 Tier 2: SA waiting settings are a read-only fetch independent of the
        // Arrived writes — overlap them (was ~195ms sequential before the start RPC).
        const waitingSettingsPromise = fetchDispatchWaitingSettings(
          supabase,
          trip.service_area_id ?? null,
        );
        // Early-return paths below must not leave an unhandled rejection.
        waitingSettingsPromise.catch(() => undefined);
        // #114: stop + trip UPDATEs are independent rows — parallelise (Tier 1 E3).
        const [{ error: stopUpdateError }, tripUpdateResult] = await Promise.all([
          supabase
            .from("trip_stops")
            .update({
              status: 'current' as StopStatus,
              arrived_at: now,
              updated_at: now,
            })
            .eq("id", pickupStop.id),
          updateTripSafe(supabase, trip_id, {
            status: CANONICAL_ARRIVED_STATUS,
            arrived_at: now,
            pickup_arrived_at: now,
            updated_at: now,
          }),
        ]);
        const tripUpdateError = tripUpdateResult.error;

        if (stopUpdateError) {
          console.error("[stop-workflow] ARRIVED_RPC_ERROR stop:", stopUpdateError);
          return errorResponse("UPDATE_FAILED", "Failed to update pickup stop", 500);
        }

        if (tripUpdateError) {
          console.error("[stop-workflow] ARRIVED_RPC_ERROR trip:", tripUpdateError);
          return errorResponse("rpc_error", "Failed to update trip status", 500, tripUpdateError);
        }

        console.log("[stop-workflow] ARRIVAL_MARKED_PICKUP_SUCCESS", {
          trip_id,
          driver_id,
        });
        lifecyclePerf?.mark("canonical_mutation_end");

        lifecyclePerf?.mark("waiting_ssot_start");
        const waitingResult = await tryStartPickupWaiting(supabase, {
          tripId: trip_id,
          trip: { ...trip, arrived_at: now, status: CANONICAL_ARRIVED_STATUS },
          pickupStop: { ...pickupStop, arrived_at: now },
          pickupLat,
          pickupLng,
          driverLat: pickupDriverLat,
          driverLng: pickupDriverLng,
          now,
          perf: lifecyclePerf,
          settingsPromise: waitingSettingsPromise,
        });
        if (waitingResult.start_error) {
          return errorResponse(
            "PICKUP_WAITING_START_FAILED",
            waitingResult.start_error,
            500,
          );
        }

        // Prefer RPC/update RETURNING row — skip confirming trips SELECT when present.
        const billingTrip = mergeTripWaitingCtx(
          {
            ...trip,
            arrived_at: now,
            pickup_arrived_at: now,
            pickup_waiting_started_at:
              waitingResult.startedAt ?? trip.pickup_waiting_started_at ?? null,
          },
          waitingResult.tripRow ?? null,
        );
        if (!billingTrip.pickup_waiting_started_at) {
          return errorResponse(
            "PICKUP_WAITING_START_FAILED",
            "pickup_waiting_started_at missing after Arrived",
            500,
          );
        }

        const updatedTrip = {
          ...billingTrip,
          status: CANONICAL_ARRIVED_STATUS,
          id: trip_id,
        };

        // CANONICAL_ARRIVE_CONFIRMED: arrival + pickup_waiting_started_at durable.
        lifecyclePerf?.mark("waiting_ssot_end");
        lifecyclePerf?.mark("CANONICAL_CONFIRMED");
        console.log("[stop-workflow] ARRIVED_RPC_RESPONSE", {
          trip_id,
          driver_id,
          trip_status: updatedTrip?.status,
          waiting_started: waitingResult.started,
          waiting_status: waitingResult.waiting_status,
          pickup_waiting_started_at: billingTrip.pickup_waiting_started_at ?? null,
        });

        // P2 — audit + customer driver_arrived must not delay Driver UI.
        // CN1: persist+deliver in waitUntil; reconcile covers isolate death.
        const passengerIdForNotify =
          typeof trip.passenger_id === "string" ? trip.passenger_id : null;
        const isMultiStopTrip = (stops?.length ?? 0) > 2;
        scheduleEdgeBackground(async () => {
          await writeTripAudit(supabase, {
            trip_id,
            driver_id,
            event_type: 'ARRIVE_AT_PICKUP_TAPPED',
            details: { arrived_at: now },
          });
          if (passengerIdForNotify) {
            const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
              kind: "driver_arrived",
              tripId: trip_id,
              passengerId: passengerIdForNotify,
              assignmentKey: driver_id,
              confirmedDriverId: driver_id,
              source: "stop-workflow:arrive_pickup",
            });
            if (intent.ok) {
              await deliverCustomerLifecycleNotify(supabase, {
                notificationId: intent.notificationId,
              });
            }
          }
          if (waitingResult.started) {
            await writeTripAudit(supabase, {
              trip_id,
              driver_id,
              event_type: 'PICKUP_WAITING_STARTED',
              details: { arrived_at: now, multi_stop: isMultiStopTrip },
            });
            if (isMultiStopTrip) {
              console.log('[stop-workflow] PICKUP_WAITING_STARTED_MULTI_STOP', {
                trip_id,
                driver_id,
                stops_count: stops?.length ?? 0,
                pickup_waiting_started_at: billingTrip.pickup_waiting_started_at ?? null,
              });
            }
          }
        }, "arrive_pickup_p2");

        // P0 money: freeze waiting admin config + build waiting_snapshot (keep on-path).
        lifecyclePerf?.mark("enrich_start");
        // #114 E9: attach in-memory stops — avoid respondOk re-select of trip_stops.
        const arriveStops = (stops ?? []).map((s) =>
          s.id === pickupStop.id
            ? {
              ...s,
              status: "current" as StopStatus,
              arrived_at: now,
              updated_at: now,
            }
            : s
        );
        const enriched = await enrichArrivalWaitingSnapshot(supabase, {
          success: true,
          action: 'arrive_pickup',
          arrival_status: 'arrived',
          waiting_started: waitingResult.started,
          waiting_status: waitingResult.waiting_status,
          allowed_radius_meters: waitingResult.allowed_radius_meters ?? null,
          distance_meters: waitingResult.distance_meters ?? null,
          trip: updatedTrip,
          stops: arriveStops,
        }, waitingResult, { scope: 'pickup', trip: billingTrip, trip_id });
        lifecyclePerf?.mark("enrich_end");
        return await respondOk(enriched, { skipSnapshotRefresh: true });
      }

      case 'start_trip': {
        lifecyclePerf?.mark("validation_start");
        console.log("[stop-workflow] START_TRIP_PAYLOAD", {
          trip_id,
          driver_id,
          trip_status: trip.status,
          started_at: trip.started_at,
          current_stop_index: trip.current_stop_index,
        });

        const pickupStop = stops?.find(s => s.stop_index === 0);
        
        if (!pickupStop) {
          return errorResponse("invalid_status", "Pickup stop not found", 400);
        }

        if (isTripTerminalStatus(trip.status)) {
          return errorResponse(
            "trip_terminal",
            `Cannot start trip in status: ${trip.status}`,
            409,
            { trip_status: trip.status },
          );
        }

        // Auto-arrive at pickup if not yet arrived (handles race conditions)
        if (pickupStop.status !== 'current' && !pickupStop.arrived_at) {
          console.log("[stop-workflow] Auto-arriving at pickup before start_trip");
          // Stop + trip rows are independent — same parallel pattern as arrive_pickup.
          const [autoStopRes, autoTripRes] = await Promise.all([
            supabase
              .from("trip_stops")
              .update({ status: 'current' as StopStatus, arrived_at: now, updated_at: now })
              .eq("id", pickupStop.id),
            updateTripSafe(supabase, trip_id, {
              status: CANONICAL_ARRIVED_STATUS,
              arrived_at: now,
              pickup_arrived_at: now,
              updated_at: now,
            }),
          ]);
          if (autoStopRes.error) {
            console.error("[stop-workflow] auto-arrive stop update failed:", autoStopRes.error);
            return errorResponse("UPDATE_FAILED", "Failed to update pickup stop", 500);
          }
          if (autoTripRes.error) {
            console.error("[stop-workflow] auto-arrive trip update failed:", autoTripRes.error);
            return errorResponse("rpc_error", "Failed to update trip status", 500, autoTripRes.error);
          }
          pickupStop.status = 'current';
          pickupStop.arrived_at = now;
          // P0 #2: auto-arrive must still create the pickup waiting instance.
          const autoWait = await ensurePickupWaitingStarted(
            supabase,
            trip_id,
            {
              arrived_at: now,
              pickup_waiting_started_at: trip.pickup_waiting_started_at ?? null,
            },
            pickupStop,
            now,
          );
          if (autoWait.ok) {
            trip.pickup_waiting_started_at = autoWait.startedAt;
            trip.arrived_at = now;
            trip.pickup_arrived_at = now;
          } else {
            console.error("[stop-workflow] AUTO_ARRIVE_WAITING_START_FAILED", {
              trip_id,
              error: autoWait.error,
            });
          }
        }

        // Idempotency: already started — waiting already frozen on first start
        if (trip.started_at) {
          console.log("[stop-workflow] Trip already started (idempotent)");
          // #110 P8: attach in-memory stops — avoid respondOk trip_stops re-select
          // (MK-261126-002 measured edge_response_build_ms=6740 on Start).
          return await respondOk({
            success: true,
            idempotent: true,
            message: "Trip already started",
            pickup_waiting_charge_pence: trip.pickup_waiting_charge_pence ?? 0,
            pickup_waiting_finalized_at: trip.pickup_waiting_finalized_at ?? null,
            trip: {
              id: trip_id,
              status: trip.status,
              started_at: trip.started_at,
              pickup_waiting_charge_pence: trip.pickup_waiting_charge_pence ?? 0,
              pickup_waiting_finalized_at: trip.pickup_waiting_finalized_at ?? null,
              current_stop_index: trip.current_stop_index ?? null,
            },
            stops: stops ?? [],
          }, { skipSnapshotRefresh: true });
        }

        lifecyclePerf?.mark("validation_end");
        lifecyclePerf?.mark("waiting_ssot_start");

        // Phase 5: one transactional RPC = pickup waiting finalize + Start transition.
        let startRpcUsed = false;
        let waitingFinal: {
          pickup_waiting_charge_pence: number;
          intervals_charged: number;
          already_finalized: boolean;
          counted_seconds: number;
        } | null = null;
        let rpcNextStopIndex: number | null = null;
        let rpcNextStopId: string | null = null;

        if (typeof trip.driver_id === "string" && trip.driver_id) {
          lifecyclePerf?.mark("waiting_canonical_rpc_start");
          const { data: startRpc, error: startRpcErr } = await supabase.rpc(
            "finalize_pickup_waiting_and_start_trip",
            {
              p_trip_id: trip_id,
              p_driver_id: trip.driver_id,
              p_now: now,
              p_body_lat: typeof driver_lat === "number" ? driver_lat : null,
              p_body_lng: typeof driver_lng === "number" ? driver_lng : null,
            },
          );
          lifecyclePerf?.mark("waiting_canonical_rpc_end");
          lifecyclePerf?.mark("waiting_ssot_end");

          if (!startRpcErr && startRpc && typeof startRpc === "object") {
            const row = startRpc as Record<string, unknown>;
            if (row.ok === true) {
              startRpcUsed = true;
              waitingFinal = {
                pickup_waiting_charge_pence:
                  typeof row.charge_pence === "number" ? row.charge_pence : 0,
                intervals_charged:
                  typeof row.intervals_charged === "number" ? row.intervals_charged : 0,
                already_finalized:
                  row.already_finalized === true ||
                  row.idempotent === true ||
                  row.already_started === true,
                counted_seconds:
                  typeof row.counted_seconds === "number" ? row.counted_seconds : 0,
              };
              rpcNextStopIndex =
                typeof row.next_stop_index === "number" ? row.next_stop_index : null;
              rpcNextStopId =
                typeof row.next_stop_id === "string" ? row.next_stop_id : null;

              // Sync in-memory pickup/next for P2 + response
              pickupStop.status = "completed";
              pickupStop.completed_at = now;
              const nextFromRpc =
                (rpcNextStopId
                  ? stops?.find((s) => s.id === rpcNextStopId)
                  : null) ??
                (rpcNextStopIndex != null
                  ? stops?.find((s) => s.stop_index === rpcNextStopIndex)
                  : null) ??
                null;
              if (nextFromRpc) {
                nextFromRpc.status = "current";
              }

              console.log("[stop-workflow] START_TRIP_WAITING_FINALIZED", {
                trip_id,
                via: "finalize_pickup_waiting_and_start_trip_rpc",
                charge_pence: waitingFinal.pickup_waiting_charge_pence,
                already_finalized: waitingFinal.already_finalized,
                counted_seconds: waitingFinal.counted_seconds,
                distance_meters: row.distance_meters ?? null,
                used_source: row.used_source ?? null,
              });

              lifecyclePerf?.mark("canonical_mutation_start");
              lifecyclePerf?.mark("canonical_mutation_end");
              lifecyclePerf?.mark("CANONICAL_CONFIRMED");

              if (row.idempotent === true || row.already_started === true) {
                return await respondOk({
                  success: true,
                  idempotent: true,
                  message: "Trip already started",
                  pickup_waiting_charge_pence: waitingFinal.pickup_waiting_charge_pence,
                  pickup_waiting_finalized_at: trip.pickup_waiting_finalized_at ?? now,
                  start_waiting_finalize_via: "rpc",
                  trip: {
                    id: trip_id,
                    status: trip.status ?? "in_progress",
                    started_at: trip.started_at ?? now,
                    pickup_waiting_charge_pence: waitingFinal.pickup_waiting_charge_pence,
                    pickup_waiting_finalized_at: trip.pickup_waiting_finalized_at ?? now,
                    current_stop_index: trip.current_stop_index ?? null,
                  },
                  stops: stops ?? [],
                }, { skipSnapshotRefresh: true });
              }

              const nextStop = nextFromRpc;
              console.log("[stop-workflow] START_TRIP success, next stop:", nextStop?.stop_index || "none", {
                pickup_waiting_charge_pence: waitingFinal.pickup_waiting_charge_pence,
                intervals_charged: waitingFinal.intervals_charged,
                already_finalized: waitingFinal.already_finalized,
                via: "finalize_pickup_waiting_and_start_trip_rpc",
              });
              const startPassengerId =
                typeof trip.passenger_id === "string" ? trip.passenger_id : null;
              scheduleEdgeBackground(async () => {
                if (!waitingFinal!.already_finalized) {
                  await writeTripAudit(supabase, {
                    trip_id,
                    driver_id,
                    event_type: "PICKUP_WAITING_FINALIZED",
                    details: {
                      pickup_waiting_charge_pence: waitingFinal!.pickup_waiting_charge_pence,
                      intervals_charged: waitingFinal!.intervals_charged,
                      via: "finalize_pickup_waiting_and_start_trip_rpc",
                    },
                  });
                  if (waitingFinal!.pickup_waiting_charge_pence > 0) {
                    await writeFareAudit(supabase, {
                      trip_id,
                      event_type: "PICKUP_WAITING_CHARGE_ADDED_TO_FARE",
                      adjustment_pence: waitingFinal!.pickup_waiting_charge_pence,
                      metadata: {
                        intervals_charged: waitingFinal!.intervals_charged,
                        source: "start_trip",
                        via: "finalize_pickup_waiting_and_start_trip_rpc",
                      },
                    });
                  }
                }
                await writeTripAudit(supabase, {
                  trip_id,
                  driver_id,
                  event_type: "START_TRIP_TAPPED",
                  details: {
                    next_stop_index: nextStop?.stop_index ?? null,
                    pickup_waiting_charge_pence: waitingFinal!.pickup_waiting_charge_pence,
                    pickup_waiting_intervals_charged: waitingFinal!.intervals_charged,
                  },
                });
                if (startPassengerId) {
                  const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
                    kind: "trip_started",
                    tripId: trip_id,
                    passengerId: startPassengerId,
                    assignmentKey: driver_id,
                    confirmedDriverId: driver_id,
                    source: "stop-workflow:start_trip",
                  });
                  if (intent.ok) {
                    await deliverCustomerLifecycleNotify(supabase, {
                      notificationId: intent.notificationId,
                    });
                  }
                }
              }, "start_trip_p2");
              return await respondOk({
                success: true,
                action: "start_trip",
                next_stop_index: nextStop?.stop_index || null,
                pickup_waiting_charge_pence: waitingFinal.pickup_waiting_charge_pence,
                pickup_waiting_intervals_charged: waitingFinal.intervals_charged,
                start_waiting_finalize_via: "rpc",
                trip: {
                  id: trip_id,
                  status: "in_progress",
                  started_at: now,
                  pickup_waiting_charge_pence: waitingFinal.pickup_waiting_charge_pence,
                  pickup_waiting_intervals_charged: waitingFinal.intervals_charged,
                  current_stop_index: nextStop?.stop_index ?? trip.current_stop_index ?? null,
                },
                // #110 P8: in-memory stops already mutated above — skip trip_stops re-select.
                stops: stops ?? [],
              }, { skipSnapshotRefresh: true });
            } else if (typeof row.error === "string") {
              const err = row.error;
              if (err === "must_arrive_pickup") {
                return errorResponse(
                  "MUST_ARRIVE_PICKUP",
                  "Arrive at pickup before starting the trip",
                  409,
                );
              }
              if (err === "trip_terminal") {
                return errorResponse(
                  "trip_terminal",
                  `Cannot start trip in status: ${String(row.trip_status ?? trip.status)}`,
                  409,
                  { trip_status: row.trip_status ?? trip.status },
                );
              }
              if (err === "pickup_stop_not_found") {
                return errorResponse("invalid_status", "Pickup stop not found", 400);
              }
              console.warn("[stop-workflow] start_trip RPC soft-fail; Edge fallback", {
                trip_id,
                error: err,
              });
            }
          } else if (startRpcErr) {
            console.warn("[stop-workflow] start_trip RPC failed; Edge fallback", {
              trip_id,
              message: startRpcErr.message,
            });
          }
        }

        if (!startRpcUsed) {
          waitingFinal = await finalizePickupWaitingOnStartTrip(
            supabase,
            trip as TripWaitingBillingCtx & {
              pickup_latitude?: number | null;
              pickup_longitude?: number | null;
            },
            trip_id,
            now,
            {
              driverLat: typeof driver_lat === "number" ? driver_lat : undefined,
              driverLng: typeof driver_lng === "number" ? driver_lng : undefined,
              pickupLat: trip.pickup_latitude ?? null,
              pickupLng: trip.pickup_longitude ?? null,
            },
          );
          lifecyclePerf?.mark("waiting_ssot_end");

          // Waiting finalize is P0 (money). Audit rows are P2 — schedule after canonical start.

          // Mark pickup as completed
          lifecyclePerf?.mark("canonical_mutation_start");
          await supabase
            .from("trip_stops")
            .update({ status: "completed" as StopStatus, completed_at: now, updated_at: now })
            .eq("id", pickupStop.id);
          // Keep in-memory stops authoritative for skipSnapshotRefresh response
          // (P8/P9 — fallback must not return pre-transition stop statuses).
          pickupStop.status = "completed";
          pickupStop.completed_at = now;

          // Find next stop (index 1)
          const nextStop = stops?.find((s) => s.stop_index === 1);
          const totalStops = stops?.length || 0;

          if (nextStop) {
            // Set next stop as current
            await supabase
              .from("trip_stops")
              .update({ status: "current" as StopStatus, updated_at: now })
              .eq("id", nextStop.id);
            nextStop.status = "current";

            const { error: startTripUpdateError } = await updateTripSafe(supabase, trip_id, {
              started_at: now,
              status: "in_progress" as TripStatus,
              current_stop_index: 1,
              current_destination_index: 1,
              current_destination_type: nextStop.type,
              current_stop_id: nextStop.id,
              stop_waiting_status: "none",
              stop_arrived_at: null,
              stop_waiting_started_at: null,
              stop_waiting_paid_started_at: null,
              stop_waiting_finalized_at: null,
              stop_waiting_charge_amount: 0,
              updated_at: now,
            });

            if (startTripUpdateError) {
              console.error("[stop-workflow] START_TRIP trip update failed:", startTripUpdateError);
              return errorResponse("rpc_error", "Failed to start trip", 500, startTripUpdateError);
            }
          } else {
            const { error: startTripUpdateError } = await updateTripSafe(supabase, trip_id, {
              started_at: now,
              status: "in_progress" as TripStatus,
              updated_at: now,
            });

            if (startTripUpdateError) {
              console.error("[stop-workflow] START_TRIP trip update failed:", startTripUpdateError);
              return errorResponse("rpc_error", "Failed to start trip", 500, startTripUpdateError);
            }
          }

          console.log("[stop-workflow] START_TRIP success, next stop:", nextStop?.stop_index || "none", {
            pickup_waiting_charge_pence: waitingFinal.pickup_waiting_charge_pence,
            intervals_charged: waitingFinal.intervals_charged,
            already_finalized: waitingFinal.already_finalized,
            via: "edge_fallback",
            total_stops: totalStops,
          });
          // CANONICAL_START_CONFIRMED: started_at + in_progress + waiting finalized.
          lifecyclePerf?.mark("canonical_mutation_end");
          lifecyclePerf?.mark("CANONICAL_CONFIRMED");
          const startPassengerId =
            typeof trip.passenger_id === "string" ? trip.passenger_id : null;
          scheduleEdgeBackground(async () => {
            if (!waitingFinal!.already_finalized) {
              await writeTripAudit(supabase, {
                trip_id,
                driver_id,
                event_type: "PICKUP_WAITING_FINALIZED",
                details: {
                  pickup_waiting_charge_pence: waitingFinal!.pickup_waiting_charge_pence,
                  intervals_charged: waitingFinal!.intervals_charged,
                },
              });
              if (waitingFinal!.pickup_waiting_charge_pence > 0) {
                await writeFareAudit(supabase, {
                  trip_id,
                  event_type: "PICKUP_WAITING_CHARGE_ADDED_TO_FARE",
                  adjustment_pence: waitingFinal!.pickup_waiting_charge_pence,
                  metadata: {
                    intervals_charged: waitingFinal!.intervals_charged,
                    source: "start_trip",
                  },
                });
              }
            }
            await writeTripAudit(supabase, {
              trip_id,
              driver_id,
              event_type: "START_TRIP_TAPPED",
              details: {
                next_stop_index: nextStop?.stop_index ?? null,
                pickup_waiting_charge_pence: waitingFinal!.pickup_waiting_charge_pence,
                pickup_waiting_intervals_charged: waitingFinal!.intervals_charged,
              },
            });
            if (startPassengerId) {
              const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
                kind: "trip_started",
                tripId: trip_id,
                passengerId: startPassengerId,
                assignmentKey: driver_id,
                confirmedDriverId: driver_id,
                source: "stop-workflow:start_trip",
              });
              if (intent.ok) {
                await deliverCustomerLifecycleNotify(supabase, {
                  notificationId: intent.notificationId,
                });
              }
            }
          }, "start_trip_p2");
          return await respondOk({
            success: true,
            action: "start_trip",
            next_stop_index: nextStop?.stop_index || null,
            pickup_waiting_charge_pence: waitingFinal.pickup_waiting_charge_pence,
            pickup_waiting_intervals_charged: waitingFinal.intervals_charged,
            start_waiting_finalize_via: "edge_fallback",
            trip: {
              id: trip_id,
              status: "in_progress",
              started_at: now,
              pickup_waiting_charge_pence: waitingFinal.pickup_waiting_charge_pence,
              pickup_waiting_intervals_charged: waitingFinal.intervals_charged,
              current_stop_index: nextStop?.stop_index ?? trip.current_stop_index ?? null,
            },
            // #110 P8: in-memory stops — skip trip_stops re-select on response build.
            stops: stops ?? [],
          }, { skipSnapshotRefresh: true });
        }

        // Unreachable: both RPC and fallback return
        return errorResponse("rpc_error", "Failed to start trip", 500);
      }

      case 'arrive_stop': {
        lifecyclePerf?.mark("validation_start");
        // Must have started trip
        if (!trip.started_at) {
          return errorResponse("NOT_STARTED", "Trip not started yet", 400);
        }

        if (!currentStop) {
          return errorResponse("NO_STOP", "No current stop found", 400);
        }

        if (currentStop.type === 'pickup') {
          return errorResponse("INVALID_STOP", "Use arrive_pickup for pickup", 400);
        }

        console.log("[stop-workflow] STOP_ARRIVE_TAP_RECEIVED", {
          trip_id,
          stop_id: currentStop.id,
          stop_index: currentStop.stop_index,
        });
        console.log("[stop-workflow] STOP_RADIUS_CHECK_STARTED", {
          trip_id,
          stop_id: currentStop.id,
          driver_lat: driver_lat ?? null,
          driver_lng: driver_lng ?? null,
        });

        const stopDriverLat = typeof driver_lat === 'number' ? driver_lat : undefined;
        const stopDriverLng = typeof driver_lng === 'number' ? driver_lng : undefined;

        const stopAlreadyArrivedFar =
          currentStop.status === 'current' && !!currentStop.arrived_at;
        if (!stopAlreadyArrivedFar) {
          const farStop = assertFarFromLocation(
            "stop",
            currentStop.lat ?? null,
            currentStop.lng ?? null,
          );
          if (farStop) return farStop;
        }

        // Idempotency: already arrived — try waiting start when inside radius
        if (currentStop.status === 'current' && currentStop.arrived_at) {
          lifecyclePerf?.mark("waiting_ssot_start");
          const waitingResult = await tryStartStopWaiting(
            supabase,
            trip,
            currentStop,
            stopDriverLat,
            stopDriverLng,
            lifecyclePerf,
          );
          lifecyclePerf?.mark("waiting_ssot_end");
          lifecyclePerf?.mark("CANONICAL_CONFIRMED");

          console.log("[stop-workflow] Already arrived at stop (idempotent)", {
            waiting_started: waitingResult.started,
            waiting_status: waitingResult.waiting_status,
          });
          // Re-emit with stable notificationId so background Customer can still
          // hydrate if the first push was missed (FCM tag dedupes duplicates).
          if (currentStop.type === "stop") {
            const idempotentStopPassengerId =
              typeof trip.passenger_id === "string" ? trip.passenger_id : null;
            scheduleEdgeBackground(async () => {
              if (!idempotentStopPassengerId) return;
              const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
                kind: "intermediate_stop_arrived",
                tripId: trip_id,
                passengerId: idempotentStopPassengerId,
                stopId: String(currentStop.stop_index),
                assignmentKey: driver_id,
                source: "stop-workflow:arrive_stop_idempotent",
              });
              if (intent.ok) {
                await deliverCustomerLifecycleNotify(supabase, {
                  notificationId: intent.notificationId,
                });
              }
            }, "arrive_stop_idempotent_p2");
          }
          // Must include stops: skipSnapshotRefresh otherwise leaves Driver on en_route_stop
          // (trip.status stays in_progress; phase needs stop.arrived_at).
          const idempotentStops = (stops ?? []).map((s) =>
            s.id === currentStop.id
              ? {
                ...s,
                status: "current" as StopStatus,
                arrived_at: currentStop.arrived_at,
                waiting_charge_active:
                  waitingResult.started || Boolean(currentStop.waiting_charge_active),
                waiting_started_at:
                  currentStop.waiting_started_at ??
                  (waitingResult.started ? currentStop.arrived_at : null),
              }
              : s
          );
          return await respondOk(await enrichArrivalWaitingSnapshot(supabase, {
            success: true,
            idempotent: true,
            action: 'arrive_stop',
            arrival_status: 'arrived',
            stop_id: currentStop.id,
            stop_index: currentStop.stop_index,
            waiting_started: waitingResult.started,
            waiting_status: waitingResult.waiting_status,
            allowed_radius_meters: waitingResult.allowed_radius_meters ?? null,
            distance_meters: waitingResult.distance_meters ?? null,
            stop_waiting_segment_created: waitingResult.stop_waiting_segment_created ?? false,
            stop_waiting_segment_id: waitingResult.stop_waiting_segment_id ?? null,
            stop_waiting_segment_stop_id: waitingResult.stop_waiting_segment_stop_id ?? currentStop.id,
            stop_waiting_geofence_skip_reason:
              waitingResult.stop_waiting_geofence_skip_reason ?? null,
            stop_waiting_geofence_open_ms:
              waitingResult.stop_waiting_geofence_open_ms ?? null,
            trip: {
              id: trip_id,
              status: trip.status,
              started_at: trip.started_at,
              stop_arrived_at: currentStop.arrived_at,
              stop_waiting_started_at:
                currentStop.waiting_started_at ??
                (waitingResult.started ? currentStop.arrived_at : null),
              stop_waiting_status: waitingResult.started
                ? "free_waiting"
                : trip.stop_waiting_status ?? null,
              current_stop_index: currentStop.stop_index,
              current_stop_id: currentStop.id,
            },
            stops: idempotentStops,
          }, waitingResult, { scope: 'stop', trip, stop: currentStop }), {
            skipSnapshotRefresh: true,
          });
        }

        // Record arrival first — waiting start is radius-gated separately.
        // Stop row + trip destination pointer are independent writes — parallelise.
        lifecyclePerf?.mark("validation_end");
        lifecyclePerf?.mark("canonical_mutation_start");
        const [arriveStopUpdate, arriveStopTripSync] = await Promise.all([
          supabase
            .from("trip_stops")
            .update({ status: 'current' as StopStatus, arrived_at: now, updated_at: now })
            .eq("id", currentStop.id),
          syncTripDestinationFields(supabase, trip_id, currentStop, {
            stop_arrived_at: now,
          }),
        ]);
        if (arriveStopUpdate.error) {
          console.error("[stop-workflow] ARRIVED_RPC_ERROR stop:", arriveStopUpdate.error);
          return errorResponse("UPDATE_FAILED", "Failed to update stop arrival", 500);
        }
        void arriveStopTripSync;

        console.log("[stop-workflow] ARRIVAL_MARKED_STOP_SUCCESS", {
          trip_id,
          stop_id: currentStop.id,
          stop_index: currentStop.stop_index,
        });
        lifecyclePerf?.mark("canonical_mutation_end");

        lifecyclePerf?.mark("waiting_ssot_start");
        const waitingResult = await tryStartStopWaiting(
          supabase,
          trip,
          { ...currentStop, arrived_at: now },
          stopDriverLat,
          stopDriverLng,
          lifecyclePerf,
        );
        lifecyclePerf?.mark("waiting_ssot_end");
        lifecyclePerf?.mark("CANONICAL_CONFIRMED");

        console.log("[stop-workflow] ARRIVE_STOP success at index:", currentStop.stop_index);
        // CANONICAL stop arrival + waiting start done. P2: audit + customer notify.
        const stopPassengerId =
          typeof trip.passenger_id === "string" ? trip.passenger_id : null;
        const stopIndexForNotify = currentStop.stop_index;
        const stopIdForAudit = currentStop.id;
        const stopType = currentStop.type;
        scheduleEdgeBackground(async () => {
          await writeTripAudit(supabase, {
            trip_id,
            driver_id,
            event_type: 'ARRIVE_AT_STOP_TAPPED',
            details: { stop_id: stopIdForAudit, stop_index: stopIndexForNotify },
          });
          if (waitingResult.started) {
            await writeTripAudit(supabase, {
              trip_id,
              driver_id,
              event_type: 'STOP_WAITING_STARTED',
              details: {
                stop_id: stopIdForAudit,
                grace_seconds: waitingResult.graceSeconds,
              },
            });
          }
          if (stopPassengerId && stopType === "stop") {
            const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
              kind: "intermediate_stop_arrived",
              tripId: trip_id,
              passengerId: stopPassengerId,
              stopId: String(stopIndexForNotify),
              assignmentKey: driver_id,
              source: "stop-workflow:arrive_stop",
            });
            if (intent.ok) {
              await deliverCustomerLifecycleNotify(supabase, {
                notificationId: intent.notificationId,
              });
            }
          }
        }, "arrive_stop_p2");
        lifecyclePerf?.mark("enrich_start");
        const arrivedStops = (stops ?? []).map((s) =>
          s.id === currentStop.id
            ? {
              ...s,
              status: "current" as StopStatus,
              arrived_at: now,
              waiting_charge_active: waitingResult.started,
              waiting_started_at: waitingResult.started ? now : null,
            }
            : s
        );
        const stopEnriched = await enrichArrivalWaitingSnapshot(supabase, {
          success: true,
          action: 'arrive_stop',
          arrival_status: 'arrived',
          stop_id: currentStop.id,
          stop_index: currentStop.stop_index,
          is_final: currentStop.type === 'dropoff',
          waiting_started: waitingResult.started,
          waiting_status: waitingResult.waiting_status,
          allowed_radius_meters: waitingResult.allowed_radius_meters ?? null,
          distance_meters: waitingResult.distance_meters ?? null,
          stop_waiting_segment_created: waitingResult.stop_waiting_segment_created ?? false,
          stop_waiting_segment_id: waitingResult.stop_waiting_segment_id ?? null,
          stop_waiting_segment_stop_id: waitingResult.stop_waiting_segment_stop_id ?? currentStop.id,
          stop_waiting_geofence_skip_reason:
            waitingResult.stop_waiting_geofence_skip_reason ?? null,
          stop_waiting_geofence_open_ms:
            waitingResult.stop_waiting_geofence_open_ms ?? null,
          trip: {
            id: trip_id,
            status: trip.status,
            started_at: trip.started_at,
            stop_arrived_at: now,
            stop_waiting_started_at: waitingResult.started ? now : null,
            stop_waiting_status: waitingResult.started ? "free_waiting" : null,
            current_stop_index: currentStop.stop_index,
            current_stop_id: currentStop.id,
          },
          stops: arrivedStops,
        }, waitingResult, {
          scope: 'stop',
          trip: { ...trip, stop_arrived_at: now },
          stop: { ...currentStop, arrived_at: now },
        });
        lifecyclePerf?.mark("enrich_end");
        return await respondOk(stopEnriched, { skipSnapshotRefresh: true });
      }

      case 'next_stop':
      case 'drive_to_next': {
        lifecyclePerf?.mark("validation_start");
        const workflowAction = action === 'drive_to_next' ? 'drive_to_next' : 'next_stop';

        // Must have started trip
        if (!trip.started_at) {
          return errorResponse("NOT_STARTED", "Trip not started yet", 400);
        }

        if (!currentStop) {
          return errorResponse("NO_STOP", "No current stop found", 400);
        }

        // Idempotent: stop already completed (double-tap Drive to Next)
        if (currentStop.status === 'completed') {
          const alreadyNext = stops?.find(
            (s) => s.stop_index > currentIndex && s.status === 'current',
          );
          if (alreadyNext) {
            console.log("[stop-workflow] drive_to_next idempotent — stop already advanced");
            const idempotentPassengerId =
              typeof trip.passenger_id === "string" ? trip.passenger_id : null;
            scheduleEdgeBackground(async () => {
              if (!idempotentPassengerId) return;
              const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
                kind: "next_leg_started",
                tripId: trip_id,
                passengerId: idempotentPassengerId,
                stopId: String(alreadyNext.stop_index),
                assignmentKey: driver_id,
                source: "stop-workflow:drive_to_next_idempotent",
              });
              if (intent.ok) {
                await deliverCustomerLifecycleNotify(supabase, {
                  notificationId: intent.notificationId,
                });
              }
            }, "drive_to_next_idempotent_p2");
            return await respondOk({
              success: true,
              idempotent: true,
              action: workflowAction,
              previous_index: currentIndex,
              new_index: alreadyNext.stop_index,
              is_final: alreadyNext.type === 'dropoff',
            });
          }
        }

        // Intermediate stops require explicit Arrive at Stop before Drive to Next
        if (currentStop.type === 'stop' && !currentStop.arrived_at) {
          return errorResponse(
            "MUST_ARRIVE_AT_STOP",
            "Tap Arrive at Stop before driving to the next destination",
            409,
          );
        }

        if (currentStop.type === 'dropoff') {
          return errorResponse(
            "USE_COMPLETE_TRIP",
            "At final destination — use Complete Trip",
            409,
          );
        }

        console.log("[stop-workflow] STOP_WAITING_END_REQUESTED", {
          trip_id,
          stop_id: currentStop.id,
          stop_index: currentStop.stop_index,
        });

        lifecyclePerf?.mark("validation_end");
        lifecyclePerf?.mark("waiting_ssot_start");

        // Phase 4: one transactional RPC = waiting finalize + leg advance.
        let driveRpcUsed = false;
        let finalizeResult: {
          chargePence: number;
          alreadyFinalized: boolean;
          countedSeconds: number;
        } | null = null;
        let nextStop: TripStopRow | null = null;
        let rpcNewIndex: number | null = null;
        let rpcIsFinal = false;

        if (typeof trip.driver_id === "string" && trip.driver_id) {
          lifecyclePerf?.mark("waiting_canonical_rpc_start");
          const { data: driveRpc, error: driveRpcErr } = await supabase.rpc(
            "finalize_stop_waiting_and_drive_to_next",
            {
              p_trip_id: trip_id,
              p_stop_id: currentStop.id,
              p_driver_id: trip.driver_id,
              p_now: now,
              p_body_lat: typeof driver_lat === "number" ? driver_lat : null,
              p_body_lng: typeof driver_lng === "number" ? driver_lng : null,
            },
          );
          lifecyclePerf?.mark("waiting_canonical_rpc_end");
          lifecyclePerf?.mark("waiting_ssot_end");

          if (!driveRpcErr && driveRpc && typeof driveRpc === "object") {
            const row = driveRpc as Record<string, unknown>;
            if (row.ok === true) {
              driveRpcUsed = true;
              finalizeResult = {
                chargePence: typeof row.charge_pence === "number" ? row.charge_pence : 0,
                alreadyFinalized: row.already_finalized === true || row.idempotent === true,
                countedSeconds:
                  typeof row.counted_seconds === "number" ? row.counted_seconds : 0,
              };
              rpcNewIndex = typeof row.new_index === "number" ? row.new_index : null;
              rpcIsFinal = row.is_final === true;
              const newStopId = typeof row.new_stop_id === "string" ? row.new_stop_id : null;
              nextStop =
                (newStopId
                  ? stops?.find((s) => s.id === newStopId)
                  : null) ??
                stops?.find((s) => s.stop_index === rpcNewIndex) ??
                null;

              console.log("[stop-workflow] STOP_WAITING_ENDED_BACKEND_ACCEPTED", {
                trip_id,
                stop_id: currentStop.id,
                charge_pence: finalizeResult.chargePence,
                already_finalized: finalizeResult.alreadyFinalized,
                via: "finalize_stop_waiting_and_drive_to_next_rpc",
                counted_seconds: finalizeResult.countedSeconds,
                distance_meters: row.distance_meters ?? null,
                used_source: row.used_source ?? null,
              });

              lifecyclePerf?.mark("canonical_mutation_start");
              lifecyclePerf?.mark("canonical_mutation_end");
              lifecyclePerf?.mark("CANONICAL_CONFIRMED");
            } else if (typeof row.error === "string") {
              const err = row.error;
              if (err === "must_arrive_at_stop") {
                return errorResponse(
                  "MUST_ARRIVE_AT_STOP",
                  "Tap Arrive at Stop before driving to the next destination",
                  409,
                );
              }
              if (err === "use_complete_trip") {
                return errorResponse(
                  "USE_COMPLETE_TRIP",
                  "At final destination — use Complete Trip",
                  409,
                );
              }
              if (err === "no_next_stop") {
                return errorResponse("NO_NEXT_STOP", "No more stops available", 400);
              }
              if (err === "not_started") {
                return errorResponse("NOT_STARTED", "Trip not started yet", 400);
              }
              console.warn("[stop-workflow] drive_to_next RPC soft-fail; Edge fallback", {
                trip_id,
                error: err,
              });
            }
          } else if (driveRpcErr) {
            console.warn("[stop-workflow] drive_to_next RPC failed; Edge fallback", {
              trip_id,
              message: driveRpcErr.message,
            });
          }
        }

        if (!driveRpcUsed) {
          const { data: stopForFinalize } = await supabase
            .from("trip_stops")
            .select(
              "id, stop_index, lat, lng, arrived_at, waiting_charge_active, waiting_started_at, waiting_stopped_at, waiting_total_amount_pence",
            )
            .eq("id", currentStop.id)
            .single();

          finalizeResult = await finalizeStopWaitingCharge(
            supabase,
            trip,
            stopForFinalize ?? currentStop,
            {
              driverLat: typeof driver_lat === "number" ? driver_lat : undefined,
              driverLng: typeof driver_lng === "number" ? driver_lng : undefined,
            },
            lifecyclePerf,
          );
          lifecyclePerf?.mark("waiting_ssot_end");

          console.log("[stop-workflow] STOP_WAITING_ENDED_BACKEND_ACCEPTED", {
            trip_id,
            stop_id: currentStop.id,
            charge_pence: finalizeResult.chargePence,
            already_finalized: finalizeResult.alreadyFinalized,
            via: "edge_fallback",
          });

          await updateTripSafe(supabase, trip_id, {
            stop_waiting_finalized_at: now,
            stop_waiting_status: "finalized",
            stop_waiting_charge_amount: finalizeResult.chargePence,
            updated_at: now,
          });

          lifecyclePerf?.mark("canonical_mutation_start");
          await supabase
            .from("trip_stops")
            .update({
              status: "completed" as StopStatus,
              arrived_at: currentStop.arrived_at || now,
              completed_at: now,
              updated_at: now,
            })
            .eq("id", currentStop.id);

          const nextStops =
            stops?.filter((s) => s.stop_index > currentIndex && s.status !== "skipped") ||
            [];
          nextStop = nextStops.length > 0 ? nextStops[0]! : null;

          if (!nextStop) {
            console.log("[stop-workflow] No next stop available");
            return errorResponse("NO_NEXT_STOP", "No more stops available", 400);
          }

          await supabase
            .from("trip_stops")
            .update({ status: "current" as StopStatus, updated_at: now })
            .eq("id", nextStop.id);

          const { error: advanceErr } = await updateTripSafe(supabase, trip_id, {
            current_stop_index: nextStop.stop_index,
            current_destination_index: nextStop.stop_index,
            current_destination_type: nextStop.type,
            current_stop_id: nextStop.id,
            stop_arrived_at: null,
            stop_waiting_started_at: null,
            stop_waiting_paid_started_at: null,
            stop_waiting_finalized_at: null,
            stop_waiting_status: nextStop.type === "stop" ? "none" : null,
            stop_waiting_charge_amount: 0,
            updated_at: now,
          });
          if (advanceErr) {
            console.error("[stop-workflow] drive_to_next trip update failed:", advanceErr);
            return errorResponse("rpc_error", "Failed to advance trip", 500, advanceErr);
          }
          lifecyclePerf?.mark("canonical_mutation_end");
          lifecyclePerf?.mark("CANONICAL_CONFIRMED");
          rpcNewIndex = nextStop.stop_index;
          rpcIsFinal = nextStop.type === "dropoff";
        }

        if (!finalizeResult || !nextStop) {
          return errorResponse("NO_NEXT_STOP", "No more stops available", 400);
        }

        console.log(
          "[stop-workflow] NEXT_STOP success:",
          currentIndex,
          "->",
          nextStop.stop_index,
        );
        const drivePassengerId =
          typeof trip.passenger_id === "string" ? trip.passenger_id : null;
        const nextIndex = nextStop.stop_index;
        const nextStopId = nextStop.id;
        const driveStopId = currentStop.id;
        const driveStopIndex = currentStop.stop_index;
        const driveChargePence = finalizeResult.chargePence;
        const driveAlreadyFinalized = finalizeResult.alreadyFinalized;
        scheduleEdgeBackground(async () => {
          await writeTripAudit(supabase, {
            trip_id,
            driver_id,
            event_type: "DRIVE_TO_NEXT_TAPPED",
            details: { stop_id: driveStopId, stop_index: driveStopIndex },
          });
          if (!driveAlreadyFinalized) {
            await writeTripAudit(supabase, {
              trip_id,
              driver_id,
              event_type: "STOP_WAITING_FINALIZED",
              details: {
                stop_id: driveStopId,
                charge_pence: driveChargePence,
              },
            });
            if (driveChargePence > 0) {
              await writeFareAudit(supabase, {
                trip_id,
                event_type: "STOP_WAITING_CHARGE_ADDED_TO_FARE",
                adjustment_pence: driveChargePence,
                metadata: { stop_id: driveStopId },
              });
            }
          }
          await writeTripAudit(supabase, {
            trip_id,
            driver_id,
            event_type: "TRIP_ADVANCED_TO_NEXT_DESTINATION",
            details: {
              from_index: currentIndex,
              to_index: nextIndex,
              next_stop_id: nextStopId,
            },
          });
          if (drivePassengerId) {
            const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
              kind: "next_leg_started",
              tripId: trip_id,
              passengerId: drivePassengerId,
              stopId: String(nextIndex),
              assignmentKey: driver_id,
              source: "stop-workflow:drive_to_next",
            });
            if (intent.ok) {
              await deliverCustomerLifecycleNotify(supabase, {
                notificationId: intent.notificationId,
              });
            }
          }
        }, "drive_to_next_p2");
        const advancedStops = (stops ?? []).map((s) => {
          if (s.id === currentStop.id) {
            return {
              ...s,
              status: "completed" as StopStatus,
              arrived_at: s.arrived_at || now,
              completed_at: now,
              waiting_charge_active: false,
              waiting_stopped_at: s.waiting_stopped_at ?? now,
              waiting_total_amount_pence: driveChargePence,
              waiting_total_seconds: finalizeResult!.countedSeconds,
            };
          }
          if (s.id === nextStop!.id) {
            return {
              ...s,
              status: "current" as StopStatus,
              arrived_at: null,
            };
          }
          return s;
        });
        return await respondOk({
          success: true,
          action: workflowAction,
          previous_index: currentIndex,
          new_index: rpcNewIndex ?? nextStop.stop_index,
          is_final: rpcIsFinal || nextStop.type === "dropoff",
          waiting_charge_pence: finalizeResult.chargePence,
          counted_seconds: finalizeResult.countedSeconds,
          drive_next_waiting_finalize_via: driveRpcUsed ? "rpc" : "edge_fallback",
          trip: {
            id: trip_id,
            status: trip.status,
            started_at: trip.started_at,
            current_stop_index: nextStop.stop_index,
            current_stop_id: nextStop.id,
            stop_arrived_at: null,
            stop_waiting_started_at: null,
            stop_waiting_status: nextStop.type === "stop" ? "none" : null,
          },
          stops: advancedStops,
        }, { skipSnapshotRefresh: true });
      }


      case 'complete_trip': {
        const stages = createStageClock(elapsed);
        stages.mark('complete_case_enter');
        publishCompleteTripO4(stages);
        /** B4-0 — flush stages on every complete_trip error exit (obs only). */
        const completeTripError = (
          ...args: Parameters<typeof errorResponse>
        ): Response => {
          const code = typeof args[0] === "string" ? args[0] : "ERROR";
          publishCompleteTripO4(
            stages,
            `error_${code.toLowerCase().replace(/[^a-z0-9_]+/g, "_")}`,
          );
          return errorResponse(...args);
        };
        // Must have started trip
        if (!trip.started_at) {
          return completeTripError("NOT_STARTED", "Trip not started yet", 400);
        }

        // Idempotency: already completed
        if (trip.status === 'completed') {
          console.log("[stop-workflow] Trip already completed (idempotent)");
          stages.mark('idempotent_already_completed');
          // #118 — heal stale pointer even when financial p2 never ran (#113).
          if (driver_id) {
            void clearDriverCurrentTripIfMatches(supabase, {
              driverId: driver_id,
              tripId: trip_id,
            });
          }
          // Bug #23: CAPTURE_QUEUE_FAILED can leave status=completed without
          // capture_requested. Recover the durable queue stamp + background
          // finalize without re-running completion / settlement writes.
          // Always return success so the Driver is never stuck on Complete.
          let paymentCaptureDeferred = false;
          const tipWindowOwnsCapture =
            Boolean(trip.tip_window_expires_at)
            && !trip.tip_window_closed_at
            && (
              isTipWindowProcessing(trip)
              || new Date(String(trip.tip_window_expires_at)).getTime() > Date.now()
            );
          if (
            requiresProviderSettlement(trip)
            && !isTripPaymentFinalised(trip.payment_status)
            && !tipWindowOwnsCapture
          ) {
            const pay = String(trip.payment_status ?? "").toLowerCase();
            const recoverableHold = new Set([
              "authorized",
              "authorised",
              "preauth_authorized",
              "preauth_authorised",
              "capture_failed",
              "pending",
              "preauth_created",
              "preauth_updated",
            ]);
            if (pay !== "capture_requested" && recoverableHold.has(pay)) {
              const { error: recoverStampErr } = await supabase.from("trips").update({
                payment_status: "capture_requested",
                payment_hold_status: "capture_requested",
                updated_at: new Date().toISOString(),
              }).eq("id", trip_id).eq("status", "completed").in(
                "payment_status",
                [...recoverableHold],
              );
              if (recoverStampErr) {
                // Still Rate-path success — sweeper covers AUTHORISED completed.
                console.error("[stop-workflow] idempotent capture_requested recover failed", {
                  trip_id,
                  error: recoverStampErr.message,
                });
              } else {
                console.log("[PAYMENT_AUDIT]", JSON.stringify({
                  stage: "auto_capture_queued_idempotent_recover",
                  trip_id,
                  source: "stop-workflow:complete_trip",
                }));
              }
            }
            const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
            const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
            scheduleEdgeBackground(async () => {
              try {
                await invokeFinalizeTripCapture(
                  supabaseUrl,
                  serviceRoleKey,
                  trip_id,
                  0,
                );
              } catch (recoverFinalizeErr) {
                console.error("[stop-workflow] idempotent recover finalize failed", {
                  trip_id,
                  error: recoverFinalizeErr instanceof Error
                    ? recoverFinalizeErr.message
                    : String(recoverFinalizeErr),
                });
              }
            }, "complete_trip_idempotent_capture_recover");
            paymentCaptureDeferred = true;
          } else if (tipWindowOwnsCapture) {
            paymentCaptureDeferred = true;
          }
          // P6: heal a Complete that wrote status=completed then died before
          // TRIP_EARNING_PENDING. Skips when TEN exists / capture settled. Never throws.
          const idemPending = await recoverMissingPendingOnIdempotentComplete(supabase, trip_id);
          if (idemPending.outcome === "inserted" || idemPending.outcome === "failed") {
            console.log("[stop-workflow] idempotent complete pending recovery", {
              trip_id,
              ...idemPending,
            });
          }
          publishCompleteTripO4(stages);
          return await respondOk({
            success: true,
            idempotent: true,
            message: "Trip already completed",
            payment_capture_deferred: paymentCaptureDeferred,
          });
        }

        // Obsolete PLATFORM_COLLECTED cash. Fail closed before waiting,
        // status, or ledger writes. DRIVER_COLLECTED cash is not this path.
        if (completeTripCashDecision(trip) === "fail_closed_operational_cash") {
          console.error("[stop-workflow]", OPERATIONAL_CASH_VIOLATION, { trip_id });
          return completeTripError(
            "FINANCIAL_MODEL_VIOLATION",
            OPERATIONAL_CASH_VIOLATION,
            409,
          );
        }

        const finalStop = stops?.find(s => s.type === 'dropoff');
        if (!finalStop) {
          return completeTripError("NO_DROPOFF", "Final stop not found", 400);
        }

        // Far-from destination Yes/No — UX already shows the modal; Edge enforces.
        // Missing GPS fail-open (matches Driver resolveFarFromLocationCheck).
        // Runs after idempotent completed short-circuit so Rate-path retries never 409.
        {
          const farComplete = assertFarFromLocation(
            "destination",
            finalStop.lat ?? trip.dropoff_latitude ?? null,
            finalStop.lng ?? trip.dropoff_longitude ?? null,
          );
          if (farComplete) {
            publishCompleteTripO4(stages, "error_far_from_location");
            return farComplete;
          }
        }

        // MK-261114-006: refuse Complete while intermediate vias remain.
        // Never force-complete pending stops as a silent side-effect of Complete.
        const pendingIntermediateStops = (stops ?? []).filter(
          (s) =>
            s.type === "stop" &&
            s.status !== "completed" &&
            s.status !== "skipped",
        );
        if (pendingIntermediateStops.length > 0) {
          return completeTripError(
            "INTERMEDIATE_STOPS_REMAIN",
            "Finish remaining stops before completing the trip.",
            409,
          );
        }

        // Payment gate is advisory (soft-allow) and independent of waiting finalize /
        // tip setup — start it now and await before completion writes so multi-stop
        // waiting close and tip reads overlap the gate RPC (~300ms class).
        stages.mark("payment_gate_start");
        const paymentGatePromise = assertPlatformCollectedCompletionPaymentGate(
          supabase,
          trip_id,
        );
        // Tip-setup early returns must not leave an unhandled rejection.
        paymentGatePromise.then(() => undefined, () => undefined);

        // P0: Close any open intermediate stop waiting before completion (multi-stop SSOT).
        // Bug #23 latency: skip aggregate waiting re-read when no open stop waiting closed.
        stages.mark('waiting_finalize_start');
        let closedOpenStopWaiting = false;
        for (const stopRow of stops ?? []) {
          if (
            stopRow.type === 'stop' &&
            stopRow.waiting_charge_active &&
            !stopRow.waiting_stopped_at
          ) {
            await finalizeStopWaitingCharge(supabase, trip, stopRow, {
              driverLat: typeof driver_lat === 'number' ? driver_lat : undefined,
              driverLng: typeof driver_lng === 'number' ? driver_lng : undefined,
            });
            closedOpenStopWaiting = true;
          }
        }
        if (closedOpenStopWaiting) {
          await updateTripTotalWaiting(supabase, trip_id);
        }
        stages.mark('waiting_finalize_end');

        stages.mark('fare_lookup_start');
        // Reuse the request trip row when waiting did not change; only re-select
        // when stop-waiting finalize may have mutated fare columns.
        let tripBeforeComplete: Record<string, unknown> = trip as Record<string, unknown>;
        if (closedOpenStopWaiting) {
          const { data: refreshedFareTrip } = await supabase
            .from("trips")
            .select("*")
            .eq("id", trip_id)
            .single();
          if (refreshedFareTrip) {
            tripBeforeComplete = refreshedFareTrip as Record<string, unknown>;
          }
        }

        const resolvedFare = resolveTripFare(tripBeforeComplete as TripFareRow);
        const finalFarePence = resolvedFare.final_fare_pence;
        const finalFareMajor = finalFarePence / 100;
        const totalWaitingPence =
          resolvedFare.arrival_waiting_charge_pence + resolvedFare.stop_waiting_charge_pence;
        stages.mark('fare_lookup_end');

        // ── PHASE 1: Complete stops + trip status + resolve commission (PARALLEL) ──
        const incompleteStopIds = (stops || [])
          .filter(s => s.status !== 'completed' && s.status !== 'skipped')
          .map(s => s.id);

        // Stamp the tip window in the same write as status=completed. The invoice
        // trigger fires on that status change and re-reads the committed row; a
        // later stamp loses the race and can email before capture.
        const tripForTipWindow = tripBeforeComplete;
        // Capture and expiry both require provider_order_id. A session-only trip
        // must not open a window they cannot close.
        let tipWindowOrderId = String(tripForTipWindow.provider_order_id ?? "").trim();
        let tipWindowOnComplete: {
          tip_window_opened_at: string;
          tip_window_expires_at: string;
          tip_window_status: string;
          tip_window_closed_at: null;
        } | null = null;
        const tipChannelEligible = isCustomerAppTipChannelEligible({
          booking_source: tripForTipWindow.booking_source as string | null,
          corporate_account_id: tripForTipWindow.corporate_account_id as string | null,
        });
        const tipBaseEligible = requiresProviderSettlement(tripForTipWindow)
          && String(tripForTipWindow.financial_model ?? "").trim().toUpperCase() ===
            "PLATFORM_COLLECTED"
          && isCardPaymentMethod(tripForTipWindow.payment_method)
          && tipChannelEligible
          && Boolean(tripForTipWindow.service_area_id);
        const tipStampEligible = tipBaseEligible
          && !isFareCapturedBlockingTipWindow({
            paymentStatus: tripForTipWindow.payment_status as string | null,
            captureAmountPence: tripForTipWindow.capture_amount_pence as number | null,
          });
        const needsOrderLookup = tipBaseEligible
          && !tipWindowOrderId
          && Boolean(tripForTipWindow.payment_session_id);
        // Always parallelise when both tip setup reads are required (identical
        // fail-closed semantics to legacy sequential). COMPLETE_TRIP_B4B kept for
        // obs / offline measure only — no longer gates the live path.
        void isCompleteTripB4bEnabled();
        const parallelTipReads = shouldParalleliseTipSetupReads({
          needsOrderLookup,
          canReadTipsEnabled: tipStampEligible,
        });

        if (parallelTipReads) {
          // Independent reads only — order lookup ∥ tips_enabled.
          stages.mark("tip_order_lookup_start");
          stages.mark("tip_area_read_start");
          const [tipSessionRes, tipAreaRes] = await Promise.all([
            supabase
              .from("payment_sessions")
              .select("provider_order_id")
              .eq("id", String(tripForTipWindow.payment_session_id))
              .maybeSingle(),
            supabase
              .from("service_areas")
              .select("tips_enabled")
              .eq("id", tripForTipWindow.service_area_id as string)
              .maybeSingle(),
          ]);
          stages.mark("tip_order_lookup_end");
          stages.mark("tip_area_read_end");
          if (tipSessionRes.error) {
            console.error("[stop-workflow] tip window order lookup failed before completion", {
              trip_id,
              error: tipSessionRes.error.message,
            });
            return completeTripError(
              "TIP_WINDOW_STAMP_UNAVAILABLE",
              "Unable to open the tip window. Please try again.",
              503,
            );
          }
          tipWindowOrderId = String(tipSessionRes.data?.provider_order_id ?? "").trim();
          if (tipWindowOrderId) tripForTipWindow.provider_order_id = tipWindowOrderId;
          if (!tipWindowOrderId) {
            console.error("[stop-workflow] tip window skipped; no provider order", { trip_id });
          } else if (tipStampEligible) {
            // Order resolved — tips_enabled fail-closed still applies.
            if (tipAreaRes.error) {
              console.error("[stop-workflow] tips_enabled read failed before completion", {
                trip_id,
                error: tipAreaRes.error.message,
              });
              return completeTripError(
                "TIP_WINDOW_STAMP_UNAVAILABLE",
                "Unable to open the tip window. Please try again.",
                503,
              );
            }
            if (
              (tipAreaRes.data as { tips_enabled?: boolean | null } | null)?.tips_enabled ===
                true
            ) {
              tipWindowOnComplete = {
                tip_window_opened_at: now,
                tip_window_expires_at: new Date(
                  new Date(now).getTime() + TIP_WINDOW_MS,
                ).toISOString(),
                tip_window_status: TIP_WINDOW_STATUS.OPEN,
                tip_window_closed_at: null,
              };
            }
          }
        } else {
          // Legacy sequential path (B4-B OFF) — identical fail-closed semantics.
          if (
            tipBaseEligible
            && (tipWindowOrderId || tripForTipWindow.payment_session_id)
          ) {
            if (!tipWindowOrderId && tripForTipWindow.payment_session_id) {
              stages.mark("tip_order_lookup_start");
              const { data: tipSession, error: tipSessionErr } = await supabase
                .from("payment_sessions")
                .select("provider_order_id")
                .eq("id", String(tripForTipWindow.payment_session_id))
                .maybeSingle();
              stages.mark("tip_order_lookup_end");
              if (tipSessionErr) {
                console.error(
                  "[stop-workflow] tip window order lookup failed before completion",
                  {
                    trip_id,
                    error: tipSessionErr.message,
                  },
                );
                return completeTripError(
                  "TIP_WINDOW_STAMP_UNAVAILABLE",
                  "Unable to open the tip window. Please try again.",
                  503,
                );
              }
              tipWindowOrderId = String(tipSession?.provider_order_id ?? "").trim();
              if (tipWindowOrderId) tripForTipWindow.provider_order_id = tipWindowOrderId;
            }
            if (!tipWindowOrderId) {
              console.error("[stop-workflow] tip window skipped; no provider order", {
                trip_id,
              });
            }
          }
          if (
            tipWindowOrderId
            && tipStampEligible
          ) {
            stages.mark("tip_area_read_start");
            const { data: tipAreaEarly, error: tipAreaEarlyErr } = await supabase
              .from("service_areas")
              .select("tips_enabled")
              .eq("id", tripForTipWindow.service_area_id as string)
              .maybeSingle();
            stages.mark("tip_area_read_end");
            if (tipAreaEarlyErr) {
              console.error("[stop-workflow] tips_enabled read failed before completion", {
                trip_id,
                error: tipAreaEarlyErr.message,
              });
              return completeTripError(
                "TIP_WINDOW_STAMP_UNAVAILABLE",
                "Unable to open the tip window. Please try again.",
                503,
              );
            }
            if (tipAreaEarly?.tips_enabled === true) {
              tipWindowOnComplete = {
                tip_window_opened_at: now,
                tip_window_expires_at: new Date(
                  new Date(now).getTime() + TIP_WINDOW_MS,
                ).toISOString(),
                tip_window_status: TIP_WINDOW_STATUS.OPEN,
                tip_window_closed_at: null,
              };
            }
          }
        }

        // Gate soft-allow: never blocks Rate. Awaited here so waiting finalize +
        // tip setup overlapped the RPC; still on-path before status=completed.
        const commissionPrefetchPromise = getDriverCommissionPct(
          supabase,
          driver_id,
          tripBeforeComplete.service_area_id as string | null,
        );
        {
          const gateResult = await paymentGatePromise;
          stages.mark("payment_gate_end");
          if (!gateResult.ok) {
            console.error("[stop-workflow] completion_payment_gate_soft_allow", {
              trip_id,
              code: gateResult.code,
              protected: gateResult.protectedPence,
              required: gateResult.requiredPence,
            });
          } else if (gateResult.paymentUnresolved) {
            console.warn("[stop-workflow] completion_payment_unresolved_allow", {
              trip_id,
              reason: gateResult.reason ?? null,
              protected: gateResult.protectedPence,
              required: gateResult.requiredPence,
            });
          }
        }

        const finalCustomerFarePence =
          nonNegInt(tripBeforeComplete.final_customer_fare_pence) || finalFarePence;

        // ── Stage 3 Controlled Cutover: consolidated `complete_trip_atomic` RPC ──
        // Enabled by default (`COMPLETE_TRIP_ATOMIC_ENABLED !== "0"`).
        // Instant rollback: `supabase secrets set COMPLETE_TRIP_ATOMIC_ENABLED=0`
        // falls back cleanly to the legacy path below, whose `.neq("status","completed")
        // .is("completed_at", null)` guard prevents replaying any committed financials.
        const completeTripAtomicEnabled =
          Deno.env.get("COMPLETE_TRIP_ATOMIC_ENABLED") !== "0";
        if (completeTripAtomicEnabled) {
          const atomicCommissionPct = Number(await commissionPrefetchPromise);
          const atomicFareTrip = {
            ...tripBeforeComplete,
            status: 'completed',
            dispatch_status: 'completed',
            completed_at: String(now),
            final_fare_pence: finalFarePence,
            final_customer_fare_pence: finalCustomerFarePence,
            pickup_waiting_charge_pence: resolvedFare.arrival_waiting_charge_pence,
            stop_waiting_charge_pence: resolvedFare.stop_waiting_charge_pence,
            stop_charge_total_pence: resolvedFare.stop_waiting_charge_pence,
            total_waiting_charge_pence: totalWaitingPence,
            waiting_charge_pence: totalWaitingPence,
            ...(tipWindowOrderId && !String(tripBeforeComplete.provider_order_id ?? "").trim()
              ? { provider_order_id: tipWindowOrderId }
              : {}),
            ...(tipWindowOnComplete ?? {}),
          };
          const atomicCashDecision = completeTripCashDecision(atomicFareTrip);
          if (atomicCashDecision === "fail_closed_operational_cash") {
            console.error("[stop-workflow]", OPERATIONAL_CASH_VIOLATION, { trip_id });
            return completeTripError(
              "FINANCIAL_MODEL_VIOLATION",
              OPERATIONAL_CASH_VIOLATION,
              409,
            );
          }
          const atomicFinancialModel =
            String(atomicFareTrip.financial_model ?? "").trim().toUpperCase();
          const atomicMayPostLedger = atomicFinancialModel === "PLATFORM_COLLECTED";
          const atomicNeedsProviderSettlement = requiresProviderSettlement(atomicFareTrip);
          const atomicProviderOrderId = tripProviderOrderId(atomicFareTrip);
          const atomicIsCard = isCardPaymentMethod(atomicFareTrip.payment_method);
          const atomicTipAmountPence =
            atomicFareTrip.tip_amount_pence || atomicFareTrip.tip_pence || 0;
          const atomicCanUseRpc =
            atomicNeedsProviderSettlement || !atomicMayPostLedger;

          if (atomicCanUseRpc) {
            const atomicSettlementRow = buildSettlementTripRow({
              trip: {
                ...atomicFareTrip,
                airport_charge_pence: resolvedFare.airport_charge_pence,
                accepted_commission_percent: atomicFareTrip.accepted_commission_percent,
                driver_tier_commission_percent: resolveTripTierPercent({
                  ...atomicFareTrip,
                  commission_pct: atomicFareTrip.commission_pct ?? atomicCommissionPct,
                }),
                commission_pct: atomicFareTrip.commission_pct ?? atomicCommissionPct,
              },
              finalFarePence,
              tipPence: atomicTipAmountPence,
              pickupWaitingChargePence: resolvedFare.arrival_waiting_charge_pence,
              stopWaitingChargePence: resolvedFare.stop_waiting_charge_pence,
            });
            const atomicSettlement = calculateTripSettlementFromTripRow(atomicSettlementRow);
            if (!atomicSettlement) {
              return completeTripError("SETTLEMENT_FAILED", "Unable to compute trip settlement", 500);
            }

            const atomicLedgerCurrency =
              (driverRowForUser?.regions as { currency_code?: string | null } | null)?.currency_code || "GBP";
            const atomicDeferForTipWindow =
              atomicNeedsProviderSettlement &&
              Boolean(atomicProviderOrderId) &&
              tipWindowOnComplete != null &&
              atomicMayPostLedger &&
              atomicIsCard &&
              isCustomerAppTipChannelEligible({
                booking_source: atomicFareTrip.booking_source,
                corporate_account_id: atomicFareTrip.corporate_account_id,
              }) &&
              !isFareCapturedBlockingTipWindow({
                paymentStatus: atomicFareTrip.payment_status,
                captureAmountPence: atomicFareTrip.capture_amount_pence,
              });
            const atomicCaptureMode: "tip_window_defer" | "capture_requested" | "none" =
              !atomicNeedsProviderSettlement
                ? "none"
                : atomicDeferForTipWindow
                ? "tip_window_defer"
                : (atomicProviderOrderId ? "capture_requested" : "none");

            stages.mark("completion_writes_start");
            stages.mark("settlement_start");
            const { data: atomicResultRaw, error: atomicRpcError } = await supabase.rpc(
              "complete_trip_atomic",
              {
                p_trip_id: trip_id,
                p_driver_id: driver_id,
                p_completed_at: now,
                p_completion: {
                  fare: finalFareMajor,
                  estimated_fare: finalFareMajor,
                  final_fare_pence: finalFarePence,
                  final_customer_fare_pence: finalCustomerFarePence,
                  pickup_waiting_charge_pence: resolvedFare.arrival_waiting_charge_pence,
                  stop_waiting_charge_pence: resolvedFare.stop_waiting_charge_pence,
                  stop_charge_total_pence: resolvedFare.stop_waiting_charge_pence,
                  total_waiting_charge_pence: totalWaitingPence,
                  waiting_charge_pence: totalWaitingPence,
                  ...(tipWindowOrderId && !String(tripBeforeComplete.provider_order_id ?? "").trim()
                    ? { provider_order_id: tipWindowOrderId }
                    : {}),
                },
                p_settlement: {
                  ...tripSettlementDbColumns(atomicSettlement),
                  tip_amount_pence: atomicTipAmountPence,
                  tip_pence: atomicTipAmountPence,
                  final_fare_pence: finalFarePence,
                },
                p_tip_window_enabled: Boolean(tipWindowOnComplete),
                p_capture_mode: atomicCaptureMode,
                p_currency: atomicLedgerCurrency,
                p_incomplete_stop_ids: incompleteStopIds.length > 0 ? incompleteStopIds : null,
              },
            );
            stages.mark("completion_writes_end");
            stages.mark("settlement_end");

            if (atomicRpcError || !atomicResultRaw) {
              console.error("[stop-workflow] complete_trip_atomic RPC failed (rolled back)", {
                trip_id,
                error: atomicRpcError?.message ?? "empty_rpc_result",
              });
              return completeTripError(
                "COMPLETION_WRITE_FAILED",
                "Unable to complete this trip. Please try again.",
                500,
                atomicRpcError,
              );
            }

            const atomicRes = atomicResultRaw as {
              ok?: boolean;
              idempotent?: boolean;
              reason?: string;
              status?: string;
              has_stacked_trip?: boolean;
              remaining_queued_count?: number;
              tip_window_expires_at?: string | null;
              tip_window_action?: string | null;
              pending_amount_pence?: number;
            };

            if (!atomicRes.ok) {
              if (atomicRes.reason === "driver_mismatch") {
                return errorResponse("trip_not_found", "Trip not found", 404);
              }
              if (atomicRes.reason === "trip_not_completable") {
                const st = String(atomicRes.status ?? "");
                const isCancelled = st.toLowerCase().includes("cancel") || st.toLowerCase() === "no_show";
                return errorResponse(
                  isCancelled ? "TRIP_CANCELLED" : "trip_terminal",
                  `Trip is terminal (${st}); action complete_trip is not allowed`,
                  409,
                  { trip_status: st },
                );
              }
              if (atomicRes.reason === "not_started") {
                return completeTripError("TRIP_NOT_STARTED", "Trip has not been started yet", 409);
              }
              return completeTripError(
                "COMPLETION_WRITE_FAILED",
                "Unable to complete this trip. Please try again.",
                500,
              );
            }

            if (atomicRes.idempotent) {
              stages.mark("idempotent_race_completed");
              publishCompleteTripO4(stages);
              return await respondOk({
                success: true,
                idempotent: true,
                atomic: true,
                message: "Trip already completed",
                payment_capture_deferred: true,
                trip: {
                  id: trip_id,
                  status: "completed",
                  dispatch_status: "completed",
                },
                stops: stops ?? [],
              }, { skipSnapshotRefresh: true });
            }

            const atomicHasStackedTrip = Boolean(atomicRes.has_stacked_trip);
            const atomicRemainingQueued = Number(atomicRes.remaining_queued_count ?? 0);
            const atomicPaymentCaptureDeferred =
              atomicNeedsProviderSettlement &&
              Boolean(atomicProviderOrderId) &&
              (atomicCaptureMode === "capture_requested" || atomicCaptureMode === "tip_window_defer");

            // Trip-bonus campaigns: idempotent non-blocking progress recording.
            void recordTripBonusProgressAfterCompletion(supabase, {
              driverId: driver_id,
              tripId: trip_id,
              serviceAreaId:
                (tripBeforeComplete.service_area_id as string | null | undefined) ?? null,
              regionId:
                (tripBeforeComplete.region_id as string | null | undefined) ??
                (driverRowForUser?.region_id as string | null | undefined) ??
                null,
              completedAt: now,
            }).catch((err) => {
              console.warn("[stop-workflow] trip-bonus progress failed", {
                trip_id,
                message: err instanceof Error ? err.message : String(err),
              });
            });

            if (atomicCaptureMode === "capture_requested" && atomicProviderOrderId) {
              const supabaseUrlBg = Deno.env.get("SUPABASE_URL") ?? "";
              const serviceRoleKeyBg = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
              console.log("[PAYMENT_AUDIT]", JSON.stringify({
                stage: "auto_capture_queued",
                trip_id,
                provider_order_id: atomicProviderOrderId,
                payment_session_id: atomicFareTrip.payment_session_id ?? null,
                source: "stop-workflow:complete_trip_atomic",
                driver_net_pence: atomicSettlement.driver_net_pence,
              }));
              scheduleEdgeBackground(async () => {
                let finalizeResult: { ok: boolean; error?: string; body?: Record<string, unknown> };
                try {
                  finalizeResult = await invokeFinalizeTripCapture(
                    supabaseUrlBg,
                    serviceRoleKeyBg,
                    trip_id,
                    0,
                  );
                } catch (finalizeErr) {
                  finalizeResult = {
                    ok: false,
                    error: finalizeErr instanceof Error ? finalizeErr.message : String(finalizeErr),
                  };
                }
                if (!finalizeResult.ok) {
                  console.error("[stop-workflow] background finalize-trip-and-capture failed:", finalizeResult.error);
                  const bodyStatus = String(
                    (finalizeResult.body as { status?: string } | undefined)?.status ?? "",
                  ).toLowerCase();
                  const bodyOkFlag = (finalizeResult.body as { success?: boolean } | undefined)?.success;
                  const isDurableRecovery =
                    bodyStatus.includes("shortfall") ||
                    bodyStatus.includes("recovery") ||
                    bodyStatus.includes("partial_capture") ||
                    bodyStatus.includes("additional_authorisation") ||
                    bodyStatus.includes("incremental");
                  const { data: freshPay } = await supabase
                    .from("trips")
                    .select("payment_status, payment_hold_status")
                    .eq("id", trip_id)
                    .maybeSingle();
                  const freshStatus = String(freshPay?.payment_status ?? "").toLowerCase();
                  const freshHold = String(freshPay?.payment_hold_status ?? "").toLowerCase();
                  const alreadyShortfall =
                    freshStatus === "payment_shortfall" ||
                    freshHold.includes("shortfall") ||
                    freshHold.includes("recovery");
                  if (isDurableRecovery || alreadyShortfall || bodyOkFlag === true) {
                    const hold = isDurableRecovery
                      ? (bodyStatus.includes("additional_authorisation") || bodyStatus.includes("incremental")
                        ? (bodyStatus.includes("fail")
                          ? "incremental_authorisation_failed"
                          : "incremental_authorisation_pending")
                        : (bodyStatus || "payment_shortfall"))
                      : (freshHold || "payment_shortfall");
                    await supabase.from("trips").update({
                      payment_status: alreadyShortfall || bodyStatus.includes("shortfall") ||
                          bodyStatus.includes("recovery") || bodyStatus.includes("partial_capture")
                        ? "payment_shortfall"
                        : (bodyStatus.includes("fail") ? "capture_failed" : "authorized"),
                      payment_hold_status: hold,
                      updated_at: new Date().toISOString(),
                    }).eq("id", trip_id);
                  } else {
                    await recordTripCaptureFailure(
                      supabase,
                      trip_id,
                      finalizeResult.error ?? "Auto capture failed",
                      atomicProviderOrderId,
                    );
                    await supabase.from("trips").update({
                      payment_status: "capture_failed",
                      payment_hold_status: "capture_failed",
                      updated_at: new Date().toISOString(),
                    }).eq("id", trip_id);
                    if (atomicHasStackedTrip) {
                      await handleQueuedTripAfterPaymentFailure(supabase, {
                        currentTripId: trip_id,
                        driverId: driver_id,
                        paymentStatus: "capture_failed",
                      });
                    }
                  }
                }
              }, "complete_trip_atomic_capture");
            } else if (atomicNeedsProviderSettlement && !atomicProviderOrderId) {
              console.error("[stop-workflow] card trip missing provider settlement identity", {
                trip_id,
                payment_method: atomicFareTrip.payment_method,
                payment_provider: atomicFareTrip.payment_provider ?? null,
                payment_session_id: atomicFareTrip.payment_session_id ?? null,
              });
              await supabase.from("trips").update({
                payment_status: "capture_failed",
                payment_hold_status: "provider_authorisation_missing",
                updated_at: new Date().toISOString(),
              }).eq("id", trip_id);
            }

            if (atomicHasStackedTrip) {
              stages.mark("stacked_promotion_enqueue");
            }
            console.log("[stop-workflow] COMPLETE_TRIP_ATOMIC success", {
              trip_id,
              tip_window_action: atomicRes.tip_window_action ?? null,
              pending_amount_pence: atomicRes.pending_amount_pence ?? 0,
              has_stacked_trip: atomicHasStackedTrip,
            });

            stages.mark("notification_enqueue");
            const completePassengerIdAtomic =
              typeof trip.passenger_id === "string" ? trip.passenger_id : null;
            const completeFinalStopIndexAtomic = finalStop.stop_index;
            const stackedTripIdForPromoteAtomic =
              typeof trip.stacked_trip_id === "string" ? trip.stacked_trip_id : null;
            scheduleEdgeBackground(async () => {
              await writeTripAudit(supabase, {
                trip_id,
                driver_id,
                event_type: "COMPLETE_TRIP_TAPPED",
                details: { final_stop_index: completeFinalStopIndexAtomic, atomic: true },
              });
              if (completePassengerIdAtomic) {
                const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
                  kind: "trip_completed",
                  tripId: trip_id,
                  passengerId: completePassengerIdAtomic,
                  assignmentKey: driver_id,
                  confirmedDriverId: driver_id,
                  source: "stop-workflow:complete_trip",
                });
                if (intent.ok) {
                  await deliverCustomerLifecycleNotify(supabase, {
                    notificationId: intent.notificationId,
                  });
                }
              }
              if (atomicHasStackedTrip) {
                const promotion = await tryPromoteStackedTripAfterCompletion(
                  supabase,
                  driver_id,
                  trip_id,
                );
                console.log("[stop-workflow] STACKED_TRIP_PROMOTION_AFTER_COMPLETE", {
                  completed_trip_id: trip_id,
                  stacked_trip_id: stackedTripIdForPromoteAtomic,
                  remaining_queued: atomicRemainingQueued,
                  promoted: promotion.promoted,
                  detail: promotion.detail ?? null,
                  source: "complete_trip_atomic_p2",
                });
              }
            }, "complete_trip_atomic_p2");

            const atomicResponseStops = (stops ?? []).map((s) => {
              if (s.status === "completed" || s.status === "skipped") return s;
              return {
                ...s,
                status: "completed" as StopStatus,
                completed_at: now,
                arrived_at: s.arrived_at ?? now,
                updated_at: now,
              };
            });
            const atomicResponsePaymentStatus =
              atomicCaptureMode === "capture_requested"
                ? "capture_requested"
                : String(atomicFareTrip.payment_status ?? trip.payment_status ?? "");
            stages.mark("response_ready");
            publishCompleteTripO4(stages);
            return await respondOk({
              success: true,
              atomic: true,
              action: "complete_trip",
              payment_capture_deferred: atomicPaymentCaptureDeferred,
              trip: {
                id: trip_id,
                status: "completed",
                dispatch_status: "completed",
                completed_at: now,
                final_fare_pence: finalFarePence,
                final_customer_fare_pence: finalCustomerFarePence,
                pickup_waiting_charge_pence: resolvedFare.arrival_waiting_charge_pence,
                stop_waiting_charge_pence: resolvedFare.stop_waiting_charge_pence,
                total_waiting_charge_pence: totalWaitingPence,
                payment_status: atomicResponsePaymentStatus,
                payment_hold_status:
                  atomicCaptureMode === "capture_requested"
                    ? "capture_requested"
                    : (atomicFareTrip.payment_hold_status ?? null),
                payment_method: atomicFareTrip.payment_method ?? trip.payment_method ?? null,
                financial_model: atomicFareTrip.financial_model ?? trip.financial_model ?? null,
                driver_id,
                passenger_id: completePassengerIdAtomic,
                stacked_trip_id: stackedTripIdForPromoteAtomic,
                tip_window_expires_at:
                  atomicRes.tip_window_expires_at ??
                  tipWindowOnComplete?.tip_window_expires_at ??
                  atomicFareTrip.tip_window_expires_at ??
                  null,
              },
              stops: atomicResponseStops,
            }, { skipSnapshotRefresh: true });
          }
        }

        stages.mark('completion_writes_start');
        const [
          ,
          completionWriteResult,
          commissionResult,
          driverRegionResult,
          queuedCountResult,
        ] = await Promise.all([
          incompleteStopIds.length > 0
            ? supabase
                .from("trip_stops")
                .update({
                  status: 'completed' as StopStatus,
                  completed_at: now,
                  arrived_at: now,
                  updated_at: now,
                })
                .in("id", incompleteStopIds)
            : Promise.resolve({ data: null, error: null }),
          supabase
            .from("trips")
            .update({
              status: 'completed' as TripStatus,
              // SSOT: dispatch_status must be 'completed' simultaneously with status='completed'.
              // Admin panel reads dispatch_status — without this, trips appear stuck in prior state.
              // promote_stacked_trip also sets 'completed' on Trip A; this is the primary write.
              dispatch_status: 'completed',
              completed_at: now,
              fare: finalFareMajor,
              estimated_fare: finalFareMajor,
              final_fare_pence: finalFarePence,
              final_customer_fare_pence: finalCustomerFarePence,
              pickup_waiting_charge_pence: resolvedFare.arrival_waiting_charge_pence,
              stop_waiting_charge_pence: resolvedFare.stop_waiting_charge_pence,
              stop_charge_total_pence: resolvedFare.stop_waiting_charge_pence,
              total_waiting_charge_pence: totalWaitingPence,
              waiting_charge_pence: totalWaitingPence,
              ...(tipWindowOrderId && !String(tripBeforeComplete.provider_order_id ?? "").trim()
                ? { provider_order_id: tipWindowOrderId }
                : {}),
              ...(tipWindowOnComplete ?? {}),
              updated_at: now,
            })
            .eq("id", trip_id)
            // P6: authoritative completion is conditional. A concurrent Complete
            // that lost the race matches 0 rows and takes the idempotent branch,
            // so it can never re-stamp completed_at / tip_window_expires_at.
            .neq("status", "completed")
            .is("completed_at", null)
            .select(
              "id, status, completed_at, tip_window_opened_at, tip_window_expires_at, tip_window_status, tip_window_closed_at",
            )
            .maybeSingle(),
          getDriverCommissionPct(supabase, driver_id, tripBeforeComplete.service_area_id as string | null),
          supabase
            .from('drivers')
            .select('region_id, total_trips, regions(currency_code)')
            .eq('id', driver_id)
            .single(),
          // Queued stacked trips may exist even if stacked_trip_id link was cleared (max 2–3).
          supabase
            .from("trips")
            .select("id", { count: "exact", head: true })
            .eq("status", "queued")
            .or(`driver_id.eq.${driver_id},confirmed_driver_id.eq.${driver_id}`),
        ]);
        if (completionWriteResult?.error) {
          console.error("[stop-workflow] complete_trip completion write failed", {
            trip_id,
            error: completionWriteResult.error.message,
          });
          return completeTripError(
            "COMPLETION_WRITE_FAILED",
            "Unable to complete this trip. Please try again.",
            500,
            completionWriteResult.error,
          );
        }
        if (!completionWriteResult?.data) {
          // Race: another writer may have completed/cancelled. Re-check for idempotent path.
          const { data: racedTrip } = await supabase
            .from("trips")
            .select("status")
            .eq("id", trip_id)
            .maybeSingle();
          if (String(racedTrip?.status ?? "").toLowerCase() === "completed") {
            stages.mark('idempotent_race_completed');
            // #118 — CAS heal pointer if the winner's p2 never ran.
            if (driver_id) {
              void clearDriverCurrentTripIfMatches(supabase, {
                driverId: driver_id,
                tripId: trip_id,
              });
            }
            // The winning Complete owns PENDING; only heal if it is still missing
            // (helper no-ops when TEN exists or capture settled).
            await recoverMissingPendingOnIdempotentComplete(supabase, trip_id);
            publishCompleteTripO4(stages);
            return await respondOk({
              success: true,
              idempotent: true,
              message: "Trip already completed",
              payment_capture_deferred: true,
              trip: {
                id: trip_id,
                status: "completed",
                dispatch_status: "completed",
              },
              stops: stops ?? [],
            }, { skipSnapshotRefresh: true });
          }
          return completeTripError(
            "COMPLETION_WRITE_FAILED",
            "Unable to complete this trip. Please try again.",
            500,
          );
        }
        stages.mark('completion_writes_end');

        // Trip-bonus campaigns: count this completed trip (idempotent RPC).
        // Never block completion on campaign credit failures.
        void recordTripBonusProgressAfterCompletion(supabase, {
          driverId: driver_id,
          tripId: trip_id,
          serviceAreaId:
            (tripBeforeComplete.service_area_id as string | null | undefined) ?? null,
          regionId:
            (tripBeforeComplete.region_id as string | null | undefined) ??
            (driverRegionResult?.data?.region_id as string | null | undefined) ??
            null,
          completedAt: now,
        }).catch((err) => {
          console.warn("[stop-workflow] trip-bonus progress failed", {
            trip_id,
            message: err instanceof Error ? err.message : String(err),
          });
        });

        const remainingQueuedCount = queuedCountResult.count ?? 0;
        const hasStackedTrip =
          trip.stacked_trip_id != null || remainingQueuedCount > 0;

        if (hasStackedTrip) {
          console.log(
            "[stop-workflow] Stacked queue present:",
            {
              stacked_trip_id: trip.stacked_trip_id,
              remaining_queued: remainingQueuedCount,
            },
            "- keeping current_trip_id for post-trip promotion",
          );
        } else if (driver_id) {
          // #118 — CAS-clear BEFORE tip/payment side-effects. Completion write is
          // already durable; do not leave dispatch blocked if a later throw (#113)
          // skips complete_trip_p2. Trigger also clears; this is fail-closed Edge.
          const cleared = await clearDriverCurrentTripIfMatches(supabase, {
            driverId: driver_id,
            tripId: trip_id,
          });
          if (cleared.error) {
            console.warn("[stop-workflow] early clear current_trip_id failed", {
              trip_id,
              error: cleared.error,
            });
          }
        }

        // ── PHASE 2: SSOT fare + payment (P0: card → finalize-trip-and-capture) ──
        // Bug #23: do not re-select the full trip — compose from the pre-complete
        // row + durable completion fields already written above.
        stages.mark('settlement_start');
        const fareTrip = {
          ...tripBeforeComplete,
          status: 'completed',
          dispatch_status: 'completed',
          completed_at: now,
          final_fare_pence: finalFarePence,
          final_customer_fare_pence: finalCustomerFarePence,
          pickup_waiting_charge_pence: resolvedFare.arrival_waiting_charge_pence,
          stop_waiting_charge_pence: resolvedFare.stop_waiting_charge_pence,
          stop_charge_total_pence: resolvedFare.stop_waiting_charge_pence,
          total_waiting_charge_pence: totalWaitingPence,
          waiting_charge_pence: totalWaitingPence,
          ...(tipWindowOrderId && !String(tripBeforeComplete.provider_order_id ?? "").trim()
            ? { provider_order_id: tipWindowOrderId }
            : {}),
          ...(tipWindowOnComplete ?? {}),
        };
        const regionData = driverRegionResult?.data?.regions as { currency_code?: string } | null;
        const ledgerCurrency = regionData?.currency_code || null;

        const CS_MAP: Record<string, string> = { GBP:'£',USD:'$',EUR:'€',INR:'₹',AED:'د.إ',CAD:'C$',AUD:'A$',KES:'KSh',NGN:'₦',ZAR:'R',PKR:'₨',BDT:'৳' };
        const cs = ledgerCurrency ? (CS_MAP[ledgerCurrency.toUpperCase()] || '') : '';

        const commissionPct = Number(commissionResult);
        const tipAmountPence = fareTrip.tip_amount_pence || fareTrip.tip_pence || 0;
        const cashDecision = completeTripCashDecision(fareTrip);
        if (cashDecision === "fail_closed_operational_cash") {
          console.error("[stop-workflow]", OPERATIONAL_CASH_VIOLATION, { trip_id });
          return completeTripError(
            "FINANCIAL_MODEL_VIOLATION",
            OPERATIONAL_CASH_VIOLATION,
            409,
          );
        }
        const tripFinancialModel =
          String(fareTrip.financial_model ?? "").trim().toUpperCase();
        const mayPostDriverWalletLedger = tripFinancialModel === "PLATFORM_COLLECTED";
        // EXISTING CODE REPAIRED — Revolut Payment Session / provider_order_id gate.
        const needsProviderSettlement = requiresProviderSettlement(fareTrip);
        const providerOrderId = tripProviderOrderId(fareTrip);
        const isCardPaymentMethodFlag = isCardPaymentMethod(fareTrip.payment_method);

        // Settle from fare row with waiting forced in — never ride-only final_customer.
        const settlementRow = buildSettlementTripRow({
          trip: {
            ...fareTrip,
            airport_charge_pence: resolvedFare.airport_charge_pence,
            accepted_commission_percent: fareTrip.accepted_commission_percent,
            driver_tier_commission_percent: resolveTripTierPercent({
              ...fareTrip,
              commission_pct: fareTrip.commission_pct ?? commissionPct,
            }),
            commission_pct: fareTrip.commission_pct ?? commissionPct,
          },
          finalFarePence,
          tipPence: tipAmountPence,
          pickupWaitingChargePence: resolvedFare.arrival_waiting_charge_pence,
          stopWaitingChargePence: resolvedFare.stop_waiting_charge_pence,
        });
        const settlement = calculateTripSettlementFromTripRow(settlementRow);
        if (!settlement) {
          return completeTripError("SETTLEMENT_FAILED", "Unable to compute trip settlement", 500);
        }
        const commissionableFarePence = settlement.commissionable_fare_pence;
        const commissionPence = settlement.commission_pence;
        const driverNetBeforeTip = settlement.driver_net_pence;
        const driverTotalEarnings = settlement.driver_total_earnings_pence;

        console.log("[stop-workflow] SSOT fare breakdown:", JSON.stringify({
          finalFarePence,
          stop_waiting_charge_pence: resolvedFare.stop_waiting_charge_pence,
          pickup_waiting_charge_pence: resolvedFare.arrival_waiting_charge_pence,
          commissionableFarePence,
          commissionPct: settlement.tier_percent_used,
          commissionPence,
          driverNetBeforeTip,
          tipAmountPence,
          driverTotalEarnings,
          cashDecision,
          needsProviderSettlement,
          provider_order_id: providerOrderId,
          payment_provider: fareTrip.payment_provider ?? null,
          ledgerCurrency,
        }));

        // Increment driver's total_trips (parallel with ledger work)
        const currentTotalTrips = driverRegionResult?.data?.total_trips || 0;
        const tripIncrementPromise = supabase
          .from("drivers")
          .update({ total_trips: currentTotalTrips + 1 })
          .eq("id", driver_id);

        // P0: Revolut card / Apple Pay / Google Pay — capture via existing finalize-trip-and-capture.
        // Tip-eligible Customer App card trips: defer capture for TIP_WINDOW_MS; TEN posts in background.
        // Other channels: stamp capture_requested, return Complete → Rate, finalize in background
        // (Bug #23). Sweeper retries capture_requested if the isolate dies.
        let paymentCaptureDeferred = false;
        if (needsProviderSettlement) {
          stages.mark('payment_capture_start');
          // Reuse tips_enabled from the completion tip-window stamp — avoid a second area read.
          const tipsEnabledForArea = tipWindowOnComplete != null;
          const deferCaptureForTipWindow =
            Boolean(providerOrderId) &&
            tipsEnabledForArea &&
            mayPostDriverWalletLedger &&
            isCardPaymentMethodFlag &&
            isCustomerAppTipChannelEligible({
              booking_source: fareTrip.booking_source,
              corporate_account_id: fareTrip.corporate_account_id,
            }) &&
            // MK-260926-001: fare already captured → capture immediately, no tip window.
            !isFareCapturedBlockingTipWindow({
              paymentStatus: fareTrip.payment_status,
              captureAmountPence: fareTrip.capture_amount_pence,
            });

          // G8 / CaptureSSOT: never post TEN during tip-window deferral.
          // SettlementSSOT posts TRIP_EARNING_NET only after provider-confirmed capture
          // (finalize / tip submit / tip-window expiry). Operational Complete→Rate stays non-blocking.
          // #98: post TRIP_EARNING_PENDING immediately — fail closed (never best-effort).
          // MK-261126-006/007 / #113: calls used voidTipWindowTen but the helper was
          // named queueTipWindowTen → ReferenceError: voidTipWindowTen is not defined
          // (HTTP 500 after completion write; PENDING never reached — #98).
          // Helper renamed to logTipWindowTenDeferred (definition matches all call sites).
          const logTipWindowTenDeferred = (label: string) => {
            console.log("[stop-workflow] tip-window TEN deferred until capture confirmed", {
              trip_id,
              label,
              driver_net_pence: settlement.driver_net_pence,
            });
          };
          const postPendingEntitlement = async (
            source: string,
          ): Promise<Response | null> => {
            if (!mayPostDriverWalletLedger || !driver_id) return null;
            const amount = pendingEntitlementAmountPence({
              driverNetPence: settlement.driver_net_pence,
              airportChargePence: settlement.airport_charge_pence,
            });
            if (amount <= 0) return null;
            stages.mark("pending_entitlement_start");
            try {
              const pendingResult = await creditTripEarningPending(supabase, {
                tripId: trip_id,
                driverId: driver_id,
                amountPence: amount,
                currency: ledgerCurrency || "GBP",
              });
              console.log("[stop-workflow] trip earning pending", {
                trip_id,
                source,
                amount_pence: amount,
                ...pendingResult,
              });
              if (!pendingResult.ok) {
                console.error("[stop-workflow] trip earning pending not durable", {
                  trip_id,
                  source,
                  reason: pendingResult.reason,
                  message: pendingResult.message ?? null,
                });
                return completeTripError(
                  "PENDING_ENTITLEMENT_FAILED",
                  "Unable to record pending trip earnings. Please try again.",
                  500,
                );
              }
              return null;
            } catch (pendingErr) {
              console.error("[stop-workflow] trip earning pending failed", {
                trip_id,
                source,
                error: pendingErr instanceof Error ? pendingErr.message : String(pendingErr),
              });
              return completeTripError(
                "PENDING_ENTITLEMENT_FAILED",
                "Unable to record pending trip earnings. Please try again.",
                500,
              );
            } finally {
              stages.mark("pending_entitlement_end");
            }
          };

          let tipWindowDeferred = false;
          if (deferCaptureForTipWindow) {
            const completedAtIso = String(
              tipWindowOnComplete?.tip_window_opened_at ?? fareTrip.completed_at ?? now,
            );
            const expiresAtIso = String(
              tipWindowOnComplete?.tip_window_expires_at
                ?? new Date(
                  new Date(completedAtIso).getTime() + TIP_WINDOW_MS,
                ).toISOString(),
            );
            const expectedOpen: ExpectedOpenTipWindow | null = tipWindowOnComplete
              ? {
                tip_window_opened_at: tipWindowOnComplete.tip_window_opened_at,
                tip_window_expires_at: tipWindowOnComplete.tip_window_expires_at,
                tip_window_status: tipWindowOnComplete.tip_window_status,
                tip_window_closed_at: null,
              }
              : null;

            stages.mark("tip_window_persist_start");
            // Verify persisted stamp (completion RETURNING), not memory alone.
            let persistedTip = completionWriteResult?.data as
              | {
                tip_window_opened_at?: string | null;
                tip_window_expires_at?: string | null;
                tip_window_status?: string | null;
                tip_window_closed_at?: string | null;
              }
              | null
              | undefined;
            const returningAuthoritative = isAuthoritativeTipWindowPersisted({
              expected: expectedOpen,
              persisted: persistedTip,
            });
            const b4aEnabled = isCompleteTripB4aEnabled();
            const tipPersistDecision = decideTipWindowPersistPath({
              b4aEnabled,
              hasExpectedOpen: Boolean(expectedOpen),
              returningAuthoritative,
              returningRowPresent: persistedTip != null,
              returningHasAllTipFields: tipWindowReturningHasAllFields(persistedTip),
            });
            let skipTipWindowColumns = tipPersistDecision.skipTipWindowColumns;
            // B4-A: skip redundant tip re-SELECT when RETURNING already proves the
            // open window. Recovery re-SELECT only when decision.performReselect.
            if (tipPersistDecision.performReselect) {
              stages.mark("tip_window_reselect_start");
              const { data: tipRow } = await supabase
                .from("trips")
                .select(
                  "tip_window_opened_at, tip_window_expires_at, tip_window_status, tip_window_closed_at",
                )
                .eq("id", trip_id)
                .maybeSingle();
              stages.mark("tip_window_reselect_end");
              persistedTip = tipRow;
              skipTipWindowColumns = isAuthoritativeTipWindowPersisted({
                expected: expectedOpen,
                persisted: tipRow,
              });
            }
            console.log("[stop-workflow] tip_window_persist_decision", {
              trip_id,
              b4a_enabled: b4aEnabled,
              decision: tipPersistDecision.action,
              reason: tipPersistDecision.reason,
              tip_window_columns_skipped: skipTipWindowColumns,
              reselect: tipPersistDecision.performReselect,
            });

            // Settlement always persists. Tip-window columns only on recovery when
            // the expected open stamp is missing/inconsistent (never reopen/extend).
            const tipSettlementPatch = buildTipWindowSettlementUpdate({
              settlementColumns: tripSettlementDbColumns(settlement),
              tipAmountPence,
              finalFarePence,
              finalCustomerFarePence:
                nonNegInt(fareTrip.final_customer_fare_pence) || finalFarePence,
              completedAtIso,
              expiresAtIso,
              skipTipWindowColumns,
              updatedAtIso: new Date().toISOString(),
            });
            // Parallel settlement stamp + PENDING (#98 fail-closed). PENDING is
            // idempotent; both must finish before Rate. Saves sequential DB wait.
            const pendingSourceForParallel = skipTipWindowColumns
              ? "tip_window_verified_settlement_only"
              : "tip_window_deferred";
            const [tipStampResult, pendingFailParallel] = await Promise.all([
              supabase.from("trips").update(tipSettlementPatch).eq("id", trip_id),
              postPendingEntitlement(pendingSourceForParallel),
            ]);
            const tipWindowStampErr = tipStampResult.error;
            stages.mark("tip_window_persist_end");
            if (pendingFailParallel) return pendingFailParallel;

            if (tipWindowStampErr && !skipTipWindowColumns && !tipWindowOnComplete) {
              // Fail open to immediate capture — never skip both stamp and finalize.
              // PENDING already posted (idempotent) for #98.
              console.error("[stop-workflow] tip window stamp failed; capturing immediately", {
                trip_id,
                error: tipWindowStampErr.message,
              });
            } else if (tipWindowStampErr && skipTipWindowColumns) {
              console.error("[stop-workflow] settlement persist failed after verified tip window", {
                trip_id,
                error: tipWindowStampErr.message,
              });
              tipWindowDeferred = true;
              paymentCaptureDeferred = true;
              logTipWindowTenDeferred("deferred tip-window TEN post failed");
            } else {
              tipWindowDeferred = true;
              paymentCaptureDeferred = true;
              logTipWindowTenDeferred("deferred tip-window TEN post failed");

              console.log("[PAYMENT_AUDIT]", JSON.stringify({
                stage: "tip_window_capture_deferred",
                trip_id,
                provider_order_id: providerOrderId,
                tip_window_expires_at: expiresAtIso,
                tip_window_ms: TIP_WINDOW_MS,
                tip_window_columns_skipped: skipTipWindowColumns,
                tip_window_persist_decision: tipPersistDecision.action,
                tip_window_persist_reason: tipPersistDecision.reason,
                tip_window_reselect: tipPersistDecision.performReselect,
                b4a_enabled: b4aEnabled,
                driver_net_pence: settlement.driver_net_pence,
                source: "stop-workflow:complete_trip",
              }));
            }
          }
          if (!tipWindowDeferred && tipWindowOnComplete) {
            // Completion write already opened the window. Do not finalize — that
            // capture is refused while the window is open and would miss TEN.
            tipWindowDeferred = true;
            paymentCaptureDeferred = true;
            logTipWindowTenDeferred("deferred tip-window TEN post failed");
            {
              const pendingFail = await postPendingEntitlement("tip_window_already_open");
              if (pendingFail) return pendingFail;
            }
          }
          if (!tipWindowDeferred) {
          // Bug #23: durable accept — stamp capture_requested + settlement, return to Rate,
          // then finalize Revolut capture in the background (same SSOT / sweeper recovery).
          stages.mark("capture_requested_stamp_start");
          const { error: captureRequestedErr } = await supabase.from("trips").update({
            ...tripSettlementDbColumns(settlement),
            tip_amount_pence: tipAmountPence,
            tip_pence: tipAmountPence,
            final_fare_pence: finalFarePence,
            final_customer_fare_pence:
              nonNegInt(fareTrip.final_customer_fare_pence) || finalFarePence,
            payment_status: "capture_requested",
            payment_hold_status: "capture_requested",
            updated_at: new Date().toISOString(),
          }).eq("id", trip_id);
          stages.mark("capture_requested_stamp_end");
          if (captureRequestedErr) {
            // Fail closed: never return Complete→Rate success without a durable queue stamp.
            console.error("[stop-workflow] capture_requested stamp failed", {
              trip_id,
              error: captureRequestedErr.message,
            });
            return completeTripError(
              "CAPTURE_QUEUE_FAILED",
              "Unable to queue payment capture. Please try again.",
              500,
              captureRequestedErr,
            );
          }
          {
            const pendingFail = await postPendingEntitlement("capture_requested");
            if (pendingFail) return pendingFail;
          }

          
          const supabaseUrl = Deno.env.get("SUPABASE_URL") ?? "";
          const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
          console.log("[PAYMENT_AUDIT]", JSON.stringify({
            stage: "auto_capture_queued",
            trip_id,
            provider_order_id: providerOrderId,
            payment_session_id: fareTrip.payment_session_id ?? null,
            source: "stop-workflow:complete_trip",
            driver_net_pence: settlement.driver_net_pence,
          }));
          paymentCaptureDeferred = true;
          scheduleEdgeBackground(async () => {
            let finalizeResult: { ok: boolean; error?: string; body?: Record<string, unknown> };
            try {
              finalizeResult = await invokeFinalizeTripCapture(
                supabaseUrl,
                serviceRoleKey,
                trip_id,
                0,
              );
            } catch (finalizeErr) {
              finalizeResult = {
                ok: false,
                error: finalizeErr instanceof Error
                  ? finalizeErr.message
                  : String(finalizeErr),
              };
            }
            if (!finalizeResult.ok) {
              console.error("[stop-workflow] background finalize-trip-and-capture failed:", finalizeResult.error);
              const bodyStatus = String(
                (finalizeResult.body as { status?: string } | undefined)?.status ?? "",
              ).toLowerCase();
              const bodyOkFlag = (finalizeResult.body as { success?: boolean } | undefined)?.success;
              const isDurableRecovery =
                bodyStatus.includes("shortfall") ||
                bodyStatus.includes("recovery") ||
                bodyStatus.includes("partial_capture") ||
                bodyStatus.includes("additional_authorisation") ||
                bodyStatus.includes("incremental");

              const { data: freshPay } = await supabase
                .from("trips")
                .select("payment_status, payment_hold_status")
                .eq("id", trip_id)
                .maybeSingle();
              const freshStatus = String(freshPay?.payment_status ?? "").toLowerCase();
              const freshHold = String(freshPay?.payment_hold_status ?? "").toLowerCase();
              const alreadyShortfall =
                freshStatus === "payment_shortfall" ||
                freshHold.includes("shortfall") ||
                freshHold.includes("recovery");

              if (isDurableRecovery || alreadyShortfall || bodyOkFlag === true) {
                const hold = isDurableRecovery
                  ? (bodyStatus.includes("additional_authorisation") || bodyStatus.includes("incremental")
                    ? (bodyStatus.includes("fail")
                      ? "incremental_authorisation_failed"
                      : "incremental_authorisation_pending")
                    : (bodyStatus || "payment_shortfall"))
                  : (freshHold || "payment_shortfall");
                await supabase.from("trips").update({
                  payment_status: alreadyShortfall || bodyStatus.includes("shortfall") ||
                      bodyStatus.includes("recovery") || bodyStatus.includes("partial_capture")
                    ? "payment_shortfall"
                    : (bodyStatus.includes("fail") ? "capture_failed" : "authorized"),
                  payment_hold_status: hold,
                  updated_at: new Date().toISOString(),
                }).eq("id", trip_id);
              } else {
                await recordTripCaptureFailure(
                  supabase,
                  trip_id,
                  finalizeResult.error ?? "Auto capture failed",
                  providerOrderId,
                );
                await supabase.from("trips").update({
                  payment_status: "capture_failed",
                  payment_hold_status: "capture_failed",
                  updated_at: new Date().toISOString(),
                }).eq("id", trip_id);
                if (hasStackedTrip) {
                  await handleQueuedTripAfterPaymentFailure(supabase, {
                    currentTripId: trip_id,
                    driverId: driver_id,
                    paymentStatus: "capture_failed",
                  });
                }
              }
            } else {
              console.log("[stop-workflow] background finalize-trip-and-capture invoked", finalizeResult.body);
              const bodyStatus = String(
                (finalizeResult.body as { status?: string } | undefined)?.status ?? "",
              ).toLowerCase();
              if (
                bodyStatus.includes("shortfall") ||
                bodyStatus.includes("recovery") ||
                bodyStatus.includes("additional_authorisation") ||
                bodyStatus.includes("incremental") ||
                bodyStatus.includes("partial_capture")
              ) {
                const colsStatus = bodyStatus.includes("shortfall") ||
                    bodyStatus.includes("recovery") ||
                    bodyStatus.includes("partial_capture")
                  ? "payment_shortfall"
                  : bodyStatus.includes("fail")
                  ? "capture_failed"
                  : "authorized";
                await supabase.from("trips").update({
                  payment_status: colsStatus,
                  payment_hold_status: bodyStatus.includes("additional_authorisation") ||
                      bodyStatus.includes("incremental")
                    ? (bodyStatus.includes("fail")
                      ? "incremental_authorisation_failed"
                      : "incremental_authorisation_pending")
                    : bodyStatus,
                  updated_at: new Date().toISOString(),
                }).eq("id", trip_id);
              }
            }
          }, "complete_trip_finalize_capture");
          }
        } else if (isCardPaymentMethodFlag && !needsProviderSettlement) {
          // Card trip without usable provider order/session — persist explicit failure.
          console.error("[stop-workflow] card trip missing provider settlement identity", {
            trip_id,
            payment_method: fareTrip.payment_method,
            payment_provider: fareTrip.payment_provider ?? null,
            payment_session_id: fareTrip.payment_session_id ?? null,
          });
          await supabase.from("trips").update({
            payment_status: "capture_failed",
            payment_hold_status: "provider_authorisation_missing",
            updated_at: new Date().toISOString(),
          }).eq("id", trip_id);
        }
        if (needsProviderSettlement || isCardPaymentMethodFlag) {
          stages.mark('payment_capture_end');
        }
        stages.mark('settlement_end');

        const skipCardLedgerInStopWorkflow = needsProviderSettlement;
        if ((commissionableFarePence > 0 || tipAmountPence > 0) && !skipCardLedgerInStopWorkflow && mayPostDriverWalletLedger) {
          stages.mark('wallet_ledger_start');
          if (cashDecision !== "not_cash") {
            console.error("[stop-workflow]", OPERATIONAL_CASH_VIOLATION, { trip_id, cashDecision });
            return completeTripError(
              "FINANCIAL_MODEL_VIOLATION",
              OPERATIONAL_CASH_VIOLATION,
              409,
            );
          }
          // No provider capture on this path. A claimed tip is not collected money.
          const ledgerTipPence = invoiceTipPenceFromConfirmedCapture({
            paymentMethod: fareTrip.payment_method,
            captureAmountPence: fareTrip.capture_amount_pence,
            finalFarePence: finalFarePence,
            requestedTipPence: tipAmountPence,
          });
          // Check all existing ledger entries in parallel
          const ledgerTypes = ['TRIP_EARNING_NET', 'PLATFORM_COMMISSION'];
          if (ledgerTipPence > 0) ledgerTypes.push('DRIVER_TIP_CREDIT');

          const existingChecks = await Promise.all(
            ledgerTypes.map(type =>
              supabase
                .from("driver_wallet_ledger")
                .select("id")
                .eq("related_trip_id", trip_id)
                .eq("type", type)
                .maybeSingle()
                .then(r => ({ type, exists: !!r.data }))
            )
          );
          const existsMap = Object.fromEntries(existingChecks.map(c => [c.type, c.exists]));

          // Build all inserts + trip fare update in parallel
          const parallelOps: any[] = [];

          const tripFareUpdate: Record<string, unknown> = {
            ...tripSettlementDbColumns(settlement),
            tip_amount_pence: tipAmountPence,
            tip_pence: tipAmountPence,
            final_fare_pence: finalFarePence,
            final_customer_fare_pence:
              nonNegInt(fareTrip.final_customer_fare_pence) || finalFarePence,
          };
          // Card payment_status is owned by finalize-trip-and-capture + provider webhook

          parallelOps.push(
            supabase.from("trips").update(tripFareUpdate).eq("id", trip_id),
          );

          if (!existsMap['TRIP_EARNING_NET']) {
            parallelOps.push(
              postTripEarningNetCanonical(supabase, {
                driverId: driver_id,
                tripId: trip_id,
                driverNetPence: driverNetBeforeTip + settlement.airport_charge_pence,
                tipPence: ledgerTipPence,
                currency: ledgerCurrency || 'GBP',
                commissionPct: settlement.tier_percent_used,
              }).then(() => ({ data: null, error: null })),
            );
          } else if (ledgerTipPence > 0 && !existsMap['DRIVER_TIP_CREDIT']) {
            // TEN already posted. Canonical poster was skipped, so add the covered tip only.
            parallelOps.push(
              supabase.from("driver_wallet_ledger").insert({
                driver_id,
                related_trip_id: trip_id,
                type: 'DRIVER_TIP_CREDIT',
                amount_pence: ledgerTipPence,
                currency: ledgerCurrency || 'GBP',
                description: `Tip from passenger (${cs}${(ledgerTipPence / 100).toFixed(2)})`,
              })
            );
          }

          if (!existsMap['PLATFORM_COMMISSION']) {
            parallelOps.push(
              supabase.from("driver_wallet_ledger").insert({
                driver_id,
                related_trip_id: trip_id,
                type: 'PLATFORM_COMMISSION',
                amount_pence: commissionPence,
                currency: ledgerCurrency || 'GBP',
                description: `Platform commission ${settlement.tier_percent_used}% on ${cs}${(commissionableFarePence / 100).toFixed(2)} (card)`,
              })
            );
          }

          // Fire all ledger inserts + fare update + trip increment in parallel
          parallelOps.push(tripIncrementPromise);
          await Promise.all(parallelOps);
          stages.mark('wallet_ledger_end');
        } else {
          // No fare — just increment trips
          await tripIncrementPromise;
        }

        // Bug #23: stacked promotion is atomic + idempotent (promote_stacked_trip RPC;
        // payment-confirm path also retries). Run off the Rate response so Complete
        // is not blocked ~400ms; Driver stays on Rate until hydrate / next offer.
        if (hasStackedTrip) {
          stages.mark('stacked_promotion_enqueue');
        }

        console.log("[stop-workflow] COMPLETE_TRIP success");
        // Financial + status completion already durable. P2: notify, audit, clear
        // current_trip_id (non-stacked), stacked promotion (stacked).
        stages.mark('notification_enqueue');
        const completePassengerId =
          typeof trip.passenger_id === "string" ? trip.passenger_id : null;
        const completeFinalStopIndex = finalStop.stop_index;
        const stackedTripIdForPromote =
          typeof trip.stacked_trip_id === "string" ? trip.stacked_trip_id : null;
        scheduleEdgeBackground(async () => {
          await writeTripAudit(supabase, {
            trip_id,
            driver_id,
            event_type: 'COMPLETE_TRIP_TAPPED',
            details: { final_stop_index: completeFinalStopIndex },
          });
          if (completePassengerId) {
            const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
              kind: "trip_completed",
              tripId: trip_id,
              passengerId: completePassengerId,
              assignmentKey: driver_id,
              confirmedDriverId: driver_id,
              source: "stop-workflow:complete_trip",
            });
            if (intent.ok) {
              await deliverCustomerLifecycleNotify(supabase, {
                notificationId: intent.notificationId,
              });
            }
          }
          if (!hasStackedTrip && driver_id) {
            // #118 — CAS duplicate of early clear (safe if already null / reassigned).
            const cleared = await clearDriverCurrentTripIfMatches(supabase, {
              driverId: driver_id,
              tripId: trip_id,
            });
            if (cleared.error) {
              console.warn("[stop-workflow] clear current_trip_id after complete failed", {
                trip_id,
                error: cleared.error,
              });
            }
          } else {
            const promotion = await tryPromoteStackedTripAfterCompletion(
              supabase,
              driver_id,
              trip_id,
            );
            console.log("[stop-workflow] STACKED_TRIP_PROMOTION_AFTER_COMPLETE", {
              completed_trip_id: trip_id,
              stacked_trip_id: stackedTripIdForPromote,
              remaining_queued: remainingQueuedCount,
              promoted: promotion.promoted,
              detail: promotion.detail ?? null,
              source: "complete_trip_p2",
            });
          }
        }, "complete_trip_p2");

        // Minimal authoritative completion envelope — skip full trip/stops re-select.
        // In-memory stops already loaded; mark incomplete rows completed for the client.
        const responseStops = (stops ?? []).map((s) => {
          if (s.status === "completed" || s.status === "skipped") return s;
          return {
            ...s,
            status: "completed" as StopStatus,
            completed_at: now,
            arrived_at: s.arrived_at ?? now,
            updated_at: now,
          };
        });
        const responsePaymentStatus = paymentCaptureDeferred
          ? "capture_requested"
          : String(fareTrip.payment_status ?? trip.payment_status ?? "");
        stages.mark('response_ready');
        publishCompleteTripO4(stages);
        return await respondOk({
          success: true,
          action: 'complete_trip',
          // Bug #23: client telemetry — capture/TEN ran (or will run) off the Rate path.
          payment_capture_deferred: paymentCaptureDeferred,
          trip: {
            id: trip_id,
            status: "completed",
            dispatch_status: "completed",
            completed_at: now,
            final_fare_pence: finalFarePence,
            final_customer_fare_pence: finalCustomerFarePence,
            pickup_waiting_charge_pence: resolvedFare.arrival_waiting_charge_pence,
            stop_waiting_charge_pence: resolvedFare.stop_waiting_charge_pence,
            total_waiting_charge_pence: totalWaitingPence,
            payment_status: responsePaymentStatus,
            payment_hold_status: paymentCaptureDeferred
              ? "capture_requested"
              : (fareTrip.payment_hold_status ?? null),
            payment_method: fareTrip.payment_method ?? trip.payment_method ?? null,
            financial_model: fareTrip.financial_model ?? trip.financial_model ?? null,
            driver_id,
            passenger_id: completePassengerId,
            stacked_trip_id: stackedTripIdForPromote,
            tip_window_expires_at:
              tipWindowOnComplete?.tip_window_expires_at
              ?? fareTrip.tip_window_expires_at
              ?? null,
          },
          stops: responseStops,
        }, { skipSnapshotRefresh: true });
      }

      default:
        return errorResponse("INVALID_ACTION", `Unknown action: ${action}`, 400);
    }

  } catch (error) {
    console.error("[stop-workflow] Error:", error);
    return errorResponse("INTERNAL_ERROR", "Internal server error", 500);
  }
});
