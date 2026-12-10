import type { AnySupabaseClient } from "../_shared/supabaseClientTypes.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import {
  securityHeaders,
  jsonHeaders,
  handleCORSPreflight,
  checkRateLimit,
  rateLimitResponse,
  getClientIP,
  successResponse,
  errorResponse,
  isValidUUID,
} from "../_shared/security.ts";
import { assertGlobalRebroadcastAllowed } from "../_shared/rebroadcastPolicy.ts";
import { finalizeNegotiationFailureAndRebroadcast, notifyCustomerNegotiationRematch } from "../_shared/negotiationFailureRematch.ts";
import {
  buildRebroadcastInvocations,
  buildVehicleTypeSelectedStuckInvocations,
  filterTripIdsWithNoPendingOffers,
  findStuckVehicleTypeSelectedTrips,
  isOfferExpiryWaveEnabled,
  isCustomerSearchWindowExhausted,
  isStaleTripRebroadcastCandidate,
  DEFAULT_MAX_BROADCAST_SEQUENCES,
  sweepExpiredOffers,
} from "../_shared/sweepExpiredOffers.ts";
import {
  filterTripIdsExcludingTerminal,
  isTripTerminalForDispatch,
} from "../_shared/tripTerminalDispatch.ts";
import {
  isScheduledInstantConversionPending,
  isScheduledWorkflowOrigin,
} from "../_shared/scheduledHandoverHoldLock.ts";
import { expireTripWhenSearchExhaustedAndNotifyCustomer } from "../_shared/customerTripLifecycleNotify.ts";
import {
  shouldTimeoutAbandonedDecisionHold,
  shouldTimeoutWaitingCustomer,
} from "../_shared/customerNegotiationDecisionHold.ts";
import { enterDriverSecondChanceAtOriginalFare } from "../_shared/customerNegotiationGrace.ts";
import { waitingCustomerExpiryAction } from "./lib/negotiationTimeoutOwner.ts";
import {
  EXPIRE_OFFERS_AUTO_DISPATCH_SOURCE,
  invokeAutoDispatchWithServiceRole,
  type DispatchTripContext,
} from "./lib/invokeAutoDispatchServiceRole.ts";
import {
  resolveExpireOffersRebroadcastConcurrency,
  runExpireOffersRebroadcastBatch,
} from "./lib/expireOffersRebroadcastRunner.ts";
import { assertCronOrServiceRoleAuth } from "../_shared/cronEdgeAuth.ts";
import { shouldRescueAwaitingActivation } from "../_shared/scheduledDepartureAckRescueGateSSOT.ts";
import {
  rescueExclusiveActivationToNearby,
} from "../_shared/scheduledActivationExclusiveRescue.ts";
import {
  SCHEDULED_ACTIVATION_EXCLUSIVE_REASON,
  resolveExclusiveActivationTimeoutDisposition,
  wasExclusiveActivationPresented,
} from "../_shared/scheduledActivationExclusiveSSOT.ts";
import {
  createRequestId,
  createStageClock,
  finishEdgeRequestLog,
  startRequestTimer,
} from "../_shared/edgeRequestTiming.ts";
import {
  markEdgeInstanceWarm,
  peekColdStartHint,
} from "../_shared/edgeFunctionTiming.ts";
import {
  createExpireOffersBudget,
  shouldSkipExpireOffersUnit,
} from "./lib/expireOffersBudgetSSOT.ts";
import {
  assertExpireOffersLeaseOwner,
  isExpireOffersSingleFlightEnabled,
  releaseExpireOffersLease,
  resolveExpireOffersBudgetMs,
  resolveExpireOffersLeaseTtlSeconds,
  tryClaimExpireOffersLease,
} from "./lib/expireOffersSingleFlightSSOT.ts";
import { tryAcquireExpireOffersSessionFence } from "./lib/expireOffersSessionFenceSSOT.ts";
import {
  indexRowsById,
  shouldAssertDurableLeaseNow,
  uniqueNonEmptyIds,
} from "./lib/expireOffersNegotiationBatchSSOT.ts";

// Rate limit: 60 requests per minute (for cron jobs)
const RATE_LIMIT_CONFIG = { limit: 60, windowMs: 60000, keyPrefix: 'expire-offers' };

/**
 * Fire-and-forget negotiation expiry push to customer and driver.
 */
async function sendNegotiationExpiredPush(
  supabaseUrl: string,
  serviceKey: string,
  supabase: AnySupabaseClient,
  tripId: string,
  offerId: string,
  driverId: string | null,
) {
  try {
    const { data: tripRow } = await supabase
      .from("trips")
      .select("passenger_id")
      .eq("id", tripId)
      .maybeSingle();

    if (tripRow?.passenger_id) {
      await fetch(`${supabaseUrl}/functions/v1/send-trip-notification`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${serviceKey}`,
        },
        body: JSON.stringify({
          userId: tripRow.passenger_id,
          tripId,
          event: "negotiation_offer_expired",
        }),
      });
    }

    if (driverId) {
      await fetch(`${supabaseUrl}/functions/v1/send-driver-notification`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${serviceKey}`,
        },
        body: JSON.stringify({
          driverId,
          type: "NEGOTIATION_UPDATE",
          title: "Fare offer expired",
          body: "The fare offer timed out.",
          data: {
            type: "NEGOTIATION_UPDATE",
            notificationType: "negotiation_offer_expired",
            offer_id: offerId,
            trip_id: tripId,
            tripId,
            offerId,
          },
        }),
      });
    }
  } catch (e) {
    console.warn("[expire-offers] negotiation_offer_expired push error:", e);
  }
}

async function loadDispatchTripContext(
  supabase: AnySupabaseClient,
  tripId: string,
): Promise<DispatchTripContext> {
  const { data } = await supabase
    .from("trips")
    .select("id, trip_number, current_broadcast_round, searching_expires_at, expires_at, dispatch_mode, scheduled_status, is_scheduled, scheduled_at")
    .eq("id", tripId)
    .maybeSingle();
  const row = data as {
    trip_number?: string | null;
    current_broadcast_round?: number | null;
    searching_expires_at?: string | null;
    expires_at?: string | null;
    dispatch_mode?: string | null;
    scheduled_status?: string | null;
    is_scheduled?: boolean | null;
    scheduled_at?: string | null;
  } | null;
  const handoverPending = isScheduledInstantConversionPending({
    dispatch_mode: row?.dispatch_mode,
    scheduled_status: row?.scheduled_status,
    is_scheduled: row?.is_scheduled,
    scheduled_at: row?.scheduled_at,
  });
  const scheduledOrigin = isScheduledWorkflowOrigin({
    dispatch_mode: row?.dispatch_mode,
    scheduled_status: row?.scheduled_status,
    is_scheduled: row?.is_scheduled,
    scheduled_at: row?.scheduled_at,
  });
  return {
    tripId,
    publicTripId: row?.trip_number ?? null,
    currentSequence: row?.current_broadcast_round ?? null,
    ttlDeadline: handoverPending
      ? null
      : row?.searching_expires_at ?? (scheduledOrigin ? null : row?.expires_at) ?? null,
  };
}

/**
 * Fire-and-forget RIDE_STOP push to dismiss native notification on driver's device.
 */
async function sendRideStopPush(
  supabaseUrl: string,
  serviceKey: string,
  driverId: string,
  reason: string,
  ids?: { offer_id?: string; trip_id?: string },
) {
  try {
    const data: Record<string, string> = {
      stopReason: reason,
      stop_reason: reason,
      offer_status: "expired",
    };
    if (ids?.offer_id) {
      data.offer_id = ids.offer_id;
      data.offerId = ids.offer_id;
    }
    if (ids?.trip_id) {
      data.trip_id = ids.trip_id;
      data.tripId = ids.trip_id;
      data.booking_id = ids.trip_id;
      data.bookingId = ids.trip_id;
    }
    await fetch(`${supabaseUrl}/functions/v1/send-driver-notification`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${serviceKey}`,
      },
      body: JSON.stringify({
        driverId,
        type: "RIDE_STOP",
        title: "Ride Update",
        body: "Ride offer expired",
        data,
      }),
    });
  } catch (e) {
    console.warn(`[expire-offers] RIDE_STOP push error for ${driverId}:`, e);
  }
}

/**
 * Expire Offers Edge Function
 * 
 * This function should be called periodically (e.g., every 5-10 seconds via cron)
 * to expire stale offers and trigger rebroadcasts for trips that need them.
 * 
 * Flow:
 * 1. Expire all pending offers that have passed their expires_at time
 * 2. Find trips that still need drivers (all offers expired/declined)
 * 3. Trigger rebroadcast for those trips (up to max rounds)
 */
Deno.serve(async (req) => {
  console.log("[expire-offers] Received request:", req.method);

  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return handleCORSPreflight();
  }
  const cronAuth = await assertCronOrServiceRoleAuth(req);
  if (!cronAuth.ok) return cronAuth.response;

  // Rate limiting
  const clientIP = getClientIP(req);
  const rateLimitResult = checkRateLimit(clientIP, RATE_LIMIT_CONFIG);
  if (!rateLimitResult.allowed) {
    console.warn("[expire-offers] Rate limit exceeded for IP:", clientIP);
    return rateLimitResponse(rateLimitResult);
  }

  const elapsed = startRequestTimer();
  const requestId = createRequestId();
  const stages = createStageClock(elapsed);
  const coldStartHint = peekColdStartHint("expire-offers");
  markEdgeInstanceWarm("expire-offers");
  stages.mark("edge_receive");

  const singleFlightEnabled = isExpireOffersSingleFlightEnabled();
  const budgetMs = singleFlightEnabled ? resolveExpireOffersBudgetMs() : 0;
  const budget = createExpireOffersBudget(elapsed, budgetMs);
  const leaseTtlSeconds = resolveExpireOffersLeaseTtlSeconds();
  let leaseOwner: string | null = null;
  let leaseMs: number | null = null;
  let staleFenced = false;
  let fenceLostReason: string | undefined;
  let sessionFenceRelease: (() => Promise<void>) | null = null;
  let sessionFenceHeld = false;
  const workUnits = {
    negotiation: 0,
    sweep: 0,
    exclusive_rescue: 0,
    stale_trip: 0,
    rebroadcast: 0,
  };

  const overlapSkipResponse = (
    reason: string,
    extra?: Record<string, unknown>,
  ) => {
    const durationMs = elapsed();
    const stageSnapshot = stages.snapshot();
    finishEdgeRequestLog("expire-offers", durationMs, {
      request_id: requestId,
      success: true,
      overlap_skipped: true,
      lease_ms: leaseMs,
      cold_start_hint: coldStartHint,
      stages_ms: stageSnapshot,
      slow_path: false,
      claim_reason: reason,
      session_fence: sessionFenceHeld,
      ...extra,
    });
    return successResponse({
      success: true,
      overlap_skipped: true,
      expired_offers: 0,
      trips_rebroadcast: 0,
      duration_ms: durationMs,
      request_id: requestId,
      stages_ms: stageSnapshot,
      cold_start_hint: coldStartHint,
      lease_ms: leaseMs,
      budget_exhausted: false,
      stale_fenced: false,
      session_fence: sessionFenceHeld,
      work_units: workUnits,
      claim_reason: reason,
    });
  };

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    /** Budget skip OR lost durable fence → do not start new mutation units. */
    let lastDurableAssertAtMs: number | null = null;
    const shouldStopNewMutationUnits = async (): Promise<boolean> => {
      if (shouldSkipExpireOffersUnit(budget)) return true;
      if (!singleFlightEnabled || !leaseOwner) return false;
      if (staleFenced) return true;
      // Session advisory still held ⇒ peer cannot reclaim; durable assert is
      // defense-in-depth and is interval-throttled while the session fence is held
      // (I-1 residual: per-unit RPC burned the full 8s negotiation budget).
      const nowMs = elapsed();
      if (
        !shouldAssertDurableLeaseNow({
          nowMs,
          lastAssertAtMs: lastDurableAssertAtMs,
          sessionFenceHeld,
        })
      ) {
        return false;
      }
      lastDurableAssertAtMs = nowMs;
      const fence = await assertExpireOffersLeaseOwner(supabase, leaseOwner);
      if (fence.stillOwner) return false;
      staleFenced = true;
      fenceLostReason = fence.reason ?? fence.error ?? "ownership_lost";
      stages.mark("lease_fence_lost");
      console.warn("[expire-offers] stale fence stop — no further mutations", {
        request_id: requestId,
        reason: fenceLostReason,
        session_fence: sessionFenceHeld,
      });
      return true;
    };

    // B1: durable lease + session advisory fence (closes check-to-use race).
    if (singleFlightEnabled) {
      stages.mark("lease_claim_start");
      const claimStarted = elapsed();
      const claim = await tryClaimExpireOffersLease(supabase, requestId, leaseTtlSeconds);
      leaseMs = elapsed() - claimStarted;
      stages.mark("lease_claim_end");
      if (!claim.acquired) {
        return overlapSkipResponse(claim.reason ?? claim.error ?? "lease_held");
      }
      leaseOwner = requestId;

      stages.mark("session_fence_start");
      const sessionFence = await tryAcquireExpireOffersSessionFence();
      sessionFenceRelease = sessionFence.release;
      sessionFenceHeld = sessionFence.acquired;
      stages.mark("session_fence_end");
      if (!sessionFence.acquired) {
        // Do not run critical section without session fence (fail closed).
        await releaseExpireOffersLease(supabase, leaseOwner);
        leaseOwner = null;
        return overlapSkipResponse(sessionFence.reason ?? "session_fence_busy", {
          session_fence_failed: true,
        });
      }
    }

    // ACK miss (~10s) is handled by pg_cron ack_timeout_sweep() → ack-timeout-sweep edge (work-gated).
    // Do not chain invoke here — it doubled Edge invocations on every expire-offers cron tick.

    // ─── 0a. Negotiation timeouts (two-phase industry standard) ───────────────
    // Customer £Y timeout → Driver second chance at original £X (same as Decline).
    // Driver £Z / second-chance timeout → exclude driver + same-trip rematch.
    stages.mark("negotiation_block_start");
    const nowIso = new Date().toISOString();

    const { data: customerResponseExpired } = await supabase
      .from("ride_offers")
      .select("id, driver_id, trip_id, negotiation_status, customer_respond_by, responded_at")
      .in("status", ["pending", "countered"])
      .eq("negotiation_status", "waiting_customer")
      .lt("customer_respond_by", nowIso);

    // Batch offer guards once — avoids N+1 SELECTs inside the timeout loop (I-1 residual).
    const customerExpiredIds = uniqueNonEmptyIds((customerResponseExpired || []).map((o) => o.id));
    let customerOfferGuards = new Map<
      string,
      { id: string; status: string | null; negotiation_status: string | null; responded_at: string | null }
    >();
    if (customerExpiredIds.length > 0) {
      const { data: guardRows } = await supabase
        .from("ride_offers")
        .select("id, status, negotiation_status, responded_at")
        .in("id", customerExpiredIds);
      customerOfferGuards = indexRowsById(guardRows ?? []);
    }

    for (const o of customerResponseExpired || []) {
      if (await shouldStopNewMutationUnits()) break;
      try {
        const offerGuard = customerOfferGuards.get(o.id) ?? null;
        if (offerGuard?.status === "accepted" || offerGuard?.negotiation_status === "confirmed") continue;
        if (
          !shouldTimeoutWaitingCustomer({
            negotiationStatus: offerGuard?.negotiation_status ?? o.negotiation_status,
            customerRespondByIso: o.customer_respond_by,
            respondedAtIso: offerGuard?.responded_at ?? o.responded_at,
            nowMs: Date.now(),
          })
        ) {
          continue;
        }

        if (
          waitingCustomerExpiryAction({
            negotiationStatus: offerGuard?.negotiation_status ?? o.negotiation_status,
            driverId: o.driver_id,
          }) === "second_chance"
        ) {
          await enterDriverSecondChanceAtOriginalFare(supabase, {
            offer_id: o.id,
            trip_id: o.trip_id,
            driver_id: o.driver_id,
            reason: "timeout_customer",
          });
        }
        console.log("[expire-offers] Customer response timeout → Driver second chance £X", o.id);
        workUnits.negotiation += 1;
      } catch (e) {
        console.warn("[expire-offers] customer grace start error", o.id, e);
      }
    }

    const { data: counterResponseExpired } = await supabase
      .from("ride_offers")
      .select("id, driver_id, trip_id, negotiation_status, customer_counter_fare, offer_snapshot, driver_respond_by")
      .in("status", ["pending", "countered"])
      .eq("negotiation_status", "waiting_driver_final")
      .not("driver_respond_by", "is", null)
      .lt("driver_respond_by", nowIso);

    const { data: graceExpiredOffers } = await supabase
      .from("ride_offers")
      .select("id, driver_id, trip_id, negotiation_status, customer_counter_fare, offer_snapshot, grace_window_expires_at")
      .in("status", ["pending", "countered"])
      .eq("negotiation_status", "declined_customer_awaiting_driver")
      .not("grace_window_expires_at", "is", null)
      .lt("grace_window_expires_at", nowIso);

    const timedOutNegotiations = [
      ...(counterResponseExpired || []),
      ...(graceExpiredOffers || []),
    ];

    // Batch offer + trip guards once for counter/grace timeouts (I-1 residual N+1).
    const timedOutOfferIds = uniqueNonEmptyIds(timedOutNegotiations.map((o) => o.id));
    const timedOutTripIds = uniqueNonEmptyIds(timedOutNegotiations.map((o) => o.trip_id));
    let timedOutOfferGuards = new Map<
      string,
      { id: string; status: string | null; negotiation_status: string | null }
    >();
    let timedOutTripGuards = new Map<
      string,
      { id: string; status: string | null; dispatch_status: string | null; driver_id: string | null }
    >();
    if (timedOutOfferIds.length > 0) {
      const { data: guardRows } = await supabase
        .from("ride_offers")
        .select("id, status, negotiation_status")
        .in("id", timedOutOfferIds);
      timedOutOfferGuards = indexRowsById(guardRows ?? []);
    }
    if (timedOutTripIds.length > 0) {
      const { data: tripRows } = await supabase
        .from("trips")
        .select("id, status, dispatch_status, driver_id")
        .in("id", timedOutTripIds);
      timedOutTripGuards = indexRowsById(tripRows ?? []);
    }

    for (const o of timedOutNegotiations) {
      if (await shouldStopNewMutationUnits()) break;
      try {
        const offerGuard = timedOutOfferGuards.get(o.id) ?? null;
        if (
          offerGuard?.status === "accepted"
          || offerGuard?.negotiation_status === "confirmed"
        ) {
          continue;
        }

        const tripGuard = timedOutTripGuards.get(o.trip_id) ?? null;
        if (
          tripGuard?.driver_id
          && (tripGuard.status === "accepted" || tripGuard.dispatch_status === "assigned")
        ) {
          continue;
        }

        const graceWindowExpiresAt =
          (o as { grace_window_expires_at?: string | null }).grace_window_expires_at;
        const isGraceExpired =
          o.negotiation_status === "declined_customer_awaiting_driver"
          && graceWindowExpiresAt
          && new Date(graceWindowExpiresAt).getTime() < Date.now();

        if (o.negotiation_status === "declined_customer_awaiting_driver" && !isGraceExpired) {
          continue;
        }

        const isWaitingDriver = o.negotiation_status === "waiting_driver_final";
        const offerNegStatus = isWaitingDriver ? "timeout_driver" : "declined_driver";
        const offerTerminalStatus = isWaitingDriver ? "expired" : "declined";

        if (o.driver_id) {
          await finalizeNegotiationFailureAndRebroadcast(supabase, {
            tripId: o.trip_id,
            failedDriverId: o.driver_id,
            offerId: o.id,
            offerTerminalStatus,
            offerNegotiationStatus: offerNegStatus,
          });
          console.log("[expire-offers] Negotiation rematch after grace/counter timeout", o.trip_id);
          workUnits.negotiation += 1;
          // Customer finding-another push is owned by finalizeNegotiationFailureAndRebroadcast.
        }
      } catch (e) {
        console.warn("[expire-offers] Negotiation timeout handler error for offer", o.id, e);
      }
    }

    // ─── 0b. Stuck negotiation safety net ────────────────────────────────────
    // Catch offers stuck in negotiation states with no deadline set (should never happen,
    // but if it does the ride is permanently stuck). Use created_at age > 90s as backstop.
    const stuckCutoff = new Date(Date.now() - 90_000).toISOString();

    const { data: stuckWaitingCustomer } = await supabase
      .from("ride_offers")
      .select("id, driver_id, trip_id, negotiation_status")
      .eq("negotiation_status", "waiting_customer")
      .is("customer_respond_by", null)
      .lt("updated_at", stuckCutoff);

    const { data: abandonedDecisionHolds } = await supabase
      .from("ride_offers")
      .select("id, driver_id, trip_id, negotiation_status, responded_at")
      .eq("negotiation_status", "waiting_customer")
      .not("responded_at", "is", null)
      .lt("responded_at", stuckCutoff);

    for (const o of [...(stuckWaitingCustomer || []), ...(abandonedDecisionHolds || [])]) {
      if (await shouldStopNewMutationUnits()) break;
      try {
        const { data: offerGuard } = await supabase
          .from("ride_offers")
          .select("status, negotiation_status")
          .eq("id", o.id)
          .maybeSingle();
        if (offerGuard?.status === "accepted" || offerGuard?.negotiation_status === "confirmed") continue;
        if (
          (o as { responded_at?: string | null }).responded_at
          && !shouldTimeoutAbandonedDecisionHold({
            negotiationStatus: offerGuard?.negotiation_status ?? o.negotiation_status,
            respondedAtIso: (o as { responded_at?: string | null }).responded_at,
            nowMs: Date.now(),
          })
        ) {
          continue;
        }

        if (
          waitingCustomerExpiryAction({
            negotiationStatus: offerGuard?.negotiation_status ?? o.negotiation_status,
            driverId: o.driver_id,
          }) === "second_chance"
        ) {
          await enterDriverSecondChanceAtOriginalFare(supabase, {
            offer_id: o.id,
            trip_id: o.trip_id,
            driver_id: o.driver_id,
            reason: "timeout_customer",
          });
        }
        console.log("[expire-offers] Stuck waiting_customer → Driver second chance £X", o.id);
        workUnits.negotiation += 1;
      } catch (e) {
        console.warn("[expire-offers] stuck waiting_customer error", o.id, e);
      }
    }

    const { data: stuckWaitingDriver } = await supabase
      .from("ride_offers")
      .select("id, driver_id, trip_id, negotiation_status")
      .eq("negotiation_status", "waiting_driver_final")
      .is("driver_respond_by", null)
      .lt("updated_at", stuckCutoff);

    for (const o of stuckWaitingDriver || []) {
      if (await shouldStopNewMutationUnits()) break;
      try {
        const { data: offerGuard } = await supabase
          .from("ride_offers")
          .select("status, negotiation_status")
          .eq("id", o.id)
          .maybeSingle();
        if (offerGuard?.status === "accepted" || offerGuard?.negotiation_status === "confirmed") continue;

        if (o.driver_id) {
          await finalizeNegotiationFailureAndRebroadcast(supabase, {
            tripId: o.trip_id,
            failedDriverId: o.driver_id,
            offerId: o.id,
            offerTerminalStatus: "expired",
            offerNegotiationStatus: "timeout_driver",
          });
          console.log("[expire-offers] Stuck waiting_driver_final (no deadline) → rematch", o.id);
          workUnits.negotiation += 1;
        }
      } catch (e) {
        console.warn("[expire-offers] stuck waiting_driver_final error", o.id, e);
      }
    }

    // ─── 0c. Stuck trips: negotiating status with no active offer ─────────────
    const { data: stuckNegotiatingTrips } = await supabase
      .from("trips")
      .select("id, negotiation_owner_driver_id, updated_at")
      .eq("status", "negotiating")
      .lt("updated_at", stuckCutoff);

    for (const t of stuckNegotiatingTrips || []) {
      if (await shouldStopNewMutationUnits()) break;
      try {
        const { count } = await supabase
          .from("ride_offers")
          .select("id", { count: "exact", head: true })
          .eq("trip_id", t.id)
          .in("negotiation_status", [
            "waiting_customer",
            "waiting_driver_final",
            "declined_customer_awaiting_driver",
          ]);

        if ((count ?? 0) === 0) {
          // Rematch trigger requires exclusion / negotiation_disabled evidence.
          // Prefer the same finalize RPC as Decline / timeout so pre-hold stays intact.
          if (t.negotiation_owner_driver_id) {
            const rematch = await finalizeNegotiationFailureAndRebroadcast(supabase, {
              tripId: t.id,
              failedDriverId: t.negotiation_owner_driver_id,
              offerId: null,
              offerTerminalStatus: "expired",
              offerNegotiationStatus: "timeout_customer",
            });
            console.log(
              "[expire-offers] Stuck negotiating trip (no active offers) → finalize rematch",
              t.id,
              rematch,
            );
            workUnits.negotiation += 1;
            continue;
          }

          await supabase
            .from("trips")
            .update({
              status: "searching_new_driver",
              dispatch_status: "broadcasting",
              broadcast_enabled: true,
              negotiation_owner_driver_id: null,
              negotiation_locked_until: null,
              current_negotiation_id: null,
              negotiation_status: "failed",
              negotiation_disabled: true,
              updated_at: new Date().toISOString(),
            })
            .eq("id", t.id)
            .eq("status", "negotiating");

          console.log("[expire-offers] Stuck negotiating trip (no active offers) → searching_new_driver", t.id);

          void notifyCustomerNegotiationRematch(supabase, t.id);

          await assertGlobalRebroadcastAllowed(supabase, t.id, "expire-offers:stuck_negotiating_trip")
            .then(async (allowed) => {
              if (allowed) {
                const tripContext = await loadDispatchTripContext(supabase, t.id);
                const dispatchResult = await invokeAutoDispatchWithServiceRole({
                  supabaseUrl,
                  serviceRoleKey: supabaseKey,
                  body: { trip_id: t.id, force_rebroadcast: true, trigger_reason: "stuck_negotiation_recovery" },
                  source: EXPIRE_OFFERS_AUTO_DISPATCH_SOURCE,
                  tripContext,
                });
                if (!dispatchResult.ok) {
                  console.error("[expire-offers] auto-dispatch non-2xx", dispatchResult.logPayload);
                }
              }
            })
            .catch((e) => console.warn("[expire-offers] stuck trip rebroadcast error", t.id, e));
          workUnits.negotiation += 1;
        }
      } catch (e) {
        console.warn("[expire-offers] stuck negotiating trip error", t.id, e);
      }
    }

    // 0. Collect pending offers passed expires_at (before RPC marks them expired)
    let soonExpiredOffers: Array<{
      id: string;
      driver_id: string | null;
      trip_id: string;
      negotiation_status: string | null;
    }> | null = null;
    let expireResult: {
      expired_count?: number;
      trips_needing_rebroadcast?: string[];
    } | null = null;

    stages.mark("negotiation_block_end");
    if (!(await shouldStopNewMutationUnits())) {
      const soonExpiredRes = await supabase
        .from("ride_offers")
        .select("id, driver_id, trip_id, negotiation_status")
        .eq("status", "pending")
        .is("negotiation_status", null)
        .lt("expires_at", new Date().toISOString());
      soonExpiredOffers = soonExpiredRes.data;

      // 1. sweep_expired_offers — mark stale pending offers expired (expire_stale_offers RPC)
      stages.mark("sweep_rpc_start");
      const sweepResult = await sweepExpiredOffers(supabase);
      stages.mark("sweep_rpc_end");
      if (!sweepResult.ok) {
        console.error("[expire-offers] sweep_expired_offers RPC error:", sweepResult.error);
        return errorResponse(
          "DB_ERROR",
          "Failed to expire offers",
          500,
          sweepResult.error,
        );
      }
      expireResult = sweepResult.result;
      workUnits.sweep += 1;
    } else {
      stages.mark(staleFenced ? "sweep_rpc_skipped_fence" : "sweep_rpc_skipped_budget");
    }

    // Send RIDE_STOP per expiring row so payloads carry offer/booking identities for native clients.
    if (soonExpiredOffers && soonExpiredOffers.length > 0) {
      console.log(`[expire-offers] Sending RIDE_STOP for ${soonExpiredOffers.length} offer row(s)`);
      for (const row of soonExpiredOffers) {
        if (!row.driver_id) continue;
        sendRideStopPush(supabaseUrl, supabaseKey, row.driver_id, "offer_expired", {
          offer_id: row.id,
          trip_id: row.trip_id,
        });
      }
    }

    console.log("[expire-offers] Expired:", expireResult);

    const expiredCount = expireResult?.expired_count || 0;
    const tripsFromRpc: string[] = expireResult?.trips_needing_rebroadcast || [];
    if (expiredCount > 0) {
      console.log("[expire-offers] offer_expired", {
        expired_count: expiredCount,
        trips_from_rpc: tripsFromRpc.length,
      });
    }

    const tripsNeedingRebroadcast = await filterTripIdsExcludingTerminal(
      supabase,
      await filterTripIdsWithNoPendingOffers(supabase, tripsFromRpc),
    );

    if (tripsNeedingRebroadcast.length > 0) {
      console.log("[expire-offers] current_wave_resolved", {
        trip_ids: tripsNeedingRebroadcast,
        count: tripsNeedingRebroadcast.length,
      });
    }

    // P2 — Exclusive scheduled activation expiry → prompt nearby fallback
    // (scheduled-dispatch STEP 1a remains the recovery/idempotent owner).
    // Push delivery failure alone never expires an offer — only server expires_at.
    stages.mark("exclusive_rescue_start");
    if (!(await shouldStopNewMutationUnits())) try {
      const { data: awaitingExclusive } = await supabase
        .from("trips")
        .select(
          "id, confirmed_driver_id, scheduled_status, status, scheduled_ack_status, scheduled_ack_deadline_at",
        )
        .eq("scheduled_status", "awaiting_activation_accept")
        .is("driver_id", null)
        .limit(40);
      if (awaitingExclusive?.length) {
        const { data: gds } = await supabase
          .from("global_dispatch_settings")
          .select(
            "max_driver_find_time_minutes, scheduled_departure_ack_grace_seconds",
          )
          .eq("singleton", true)
          .maybeSingle();
        const maxFind = Math.max(1, Number(gds?.max_driver_find_time_minutes ?? 6) || 6);
        const graceSeconds = Math.max(
          0,
          Number(gds?.scheduled_departure_ack_grace_seconds ?? 10) || 10,
        );
        const nowIso = new Date().toISOString();
        const nowMs = Date.parse(nowIso);
        for (const trip of awaitingExclusive) {
          if (await shouldStopNewMutationUnits()) break;
          if (isTripTerminalForDispatch(trip)) continue;
          const confirmedId = String(trip.confirmed_driver_id ?? "").trim();
          if (!confirmedId) continue;
          const { data: openOffers } = await supabase
            .from("ride_offers")
            .select("id")
            .eq("trip_id", trip.id)
            .eq("driver_id", confirmedId)
            .in("status", ["pending", "offered"])
            .gt("expires_at", nowIso)
            .limit(1);
          const gate = shouldRescueAwaitingActivation({
            nowMs,
            ackStatus: (trip as { scheduled_ack_status?: string }).scheduled_ack_status,
            ackDeadlineAt: (trip as { scheduled_ack_deadline_at?: string })
              .scheduled_ack_deadline_at,
            graceSeconds,
            hasOpenLiveOffer: Boolean(openOffers?.length),
          });
          if (!gate.rescue) continue;
          const { data: exclusiveOfferRows } = await supabase
            .from("ride_offers")
            .select("ack_at, delivered_at, created_at")
            .eq("trip_id", trip.id)
            .eq("driver_id", confirmedId)
            .order("created_at", { ascending: false })
            .limit(5);
          const offerPresented = (exclusiveOfferRows ?? []).some((row) =>
            wasExclusiveActivationPresented(row)
          );
          const disposition = gate.reason === "acknowledgement_timeout"
            ? resolveExclusiveActivationTimeoutDisposition({ offerPresented })
            : {
              reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.expiredImmediate,
              excludeDriver: true,
            };
          await rescueExclusiveActivationToNearby(supabase, {
            tripId: trip.id,
            reason: disposition.reason,
            maxFindDriverMinutes: maxFind,
            supabaseUrl,
            supabaseServiceKey: supabaseKey,
            excludeDriverId: disposition.excludeDriver ? confirmedId : null,
            offerPresented,
            expireOpenOffers: true,
          });
          workUnits.exclusive_rescue += 1;
        }
      }
    } catch (exclusiveRescueErr) {
      console.warn("[expire-offers] exclusive activation rescue failed:", exclusiveRescueErr);
    }
    stages.mark("exclusive_rescue_end");

    // 2. Find trips with all offers resolved but still searching
    // Scan & Go retired (trips.scan_go dropped 20260903121500) — do not SELECT or branch on it.
    stages.mark("stale_trip_scan_start");
    let staleTrips: Array<Record<string, unknown>> | null = null;
    let tripsError: { message?: string } | null = null;
    if (!(await shouldStopNewMutationUnits())) {
      const staleRes = await supabase
        .from("trips")
        .select("id, current_broadcast_round, max_broadcast_rounds, broadcast_enabled, status, scheduled_status, dispatch_status, dispatch_mode, is_scheduled, scheduled_at, passenger_id, searching_expires_at")
        .in("status", ["searching", "searching_new_driver", "offered", "pending", "broadcasting"])
        // Include legacy offer_create_blocked so MK-261106-007 stranded converts can resume.
        .in("dispatch_status", ["broadcasting", "offer_create_blocked"]);
      staleTrips = staleRes.data as Array<Record<string, unknown>> | null;
      tripsError = staleRes.error;
    }

    if (tripsError) {
      console.error("[expire-offers] Error fetching trips:", tripsError);
    }

    // Check which trips have no pending offers left
    const tripsToRebroadcast: string[] = [];
    const searchWindowRecheckTripIds: string[] = [];

    for (const trip of (staleTrips || [])) {
      if (await shouldStopNewMutationUnits()) break;
      if (isTripTerminalForDispatch(trip)) {
        continue;
      }
      if ((trip as { broadcast_enabled?: boolean }).broadcast_enabled === false) {
        continue;
      }
      // Validate trip ID
      const tripId = String(trip.id ?? "");
      if (!isValidUUID(tripId)) {
        console.warn("[expire-offers] Invalid trip ID found, skipping:", trip.id);
        continue;
      }

      // Check if trip has any pending offers
      const { count } = await supabase
        .from("ride_offers")
        .select("id", { count: "exact", head: true })
        .eq("trip_id", tripId)
        .eq("status", "pending");

      if (count === 0) {
        // No pending offers - check if we should rebroadcast
        const currentRound = Number(trip.current_broadcast_round || 0);
        // trips.max_broadcast_rounds is absolute sequences (cycles × 3).
        const maxRounds = Number(trip.max_broadcast_rounds || DEFAULT_MAX_BROADCAST_SEQUENCES);

        // Offer history unstrands current_broadcast_round=0 after convert/collision.
        const { data: maxRoundRow } = await supabase
          .from("ride_offers")
          .select("broadcast_round")
          .eq("trip_id", tripId)
          .order("broadcast_round", { ascending: false })
          .limit(1)
          .maybeSingle();
        const maxExistingOfferRound = Number(maxRoundRow?.broadcast_round ?? 0);
        const searchingExpiresAt =
          (trip as { searching_expires_at?: string | null }).searching_expires_at ?? null;
        const searchTtlExhausted = isCustomerSearchWindowExhausted({
          searching_expires_at: searchingExpiresAt,
        });

        // #CUST-BOOK-1 — authoritative search TTL wins over remaining wave budget.
        // One zero-offer wave must not expire early; past searching_expires_at must
        // not leave Searching/broadcasting indefinitely (MK-261129-003).
        if (searchTtlExhausted && !isScheduledInstantConversionPending(trip)) {
          const { expired, rpcError: expireErr } =
            await expireTripWhenSearchExhaustedAndNotifyCustomer(supabase, {
              tripId,
              passengerId: (trip as { passenger_id?: string | null }).passenger_id ?? null,
            });
          workUnits.stale_trip += 1;
          if (expireErr) {
            console.warn(
              "[expire-offers] expire_trip_when_search_exhausted failed:",
              tripId,
              expireErr,
            );
          } else if (expired === true) {
            console.log("[expire-offers] trip_expired_after_search_ttl", {
              trip_id: tripId,
              searching_expires_at: searchingExpiresAt,
              current_broadcast_round: currentRound,
              max_broadcast_rounds: maxRounds,
            });
          } else {
            searchWindowRecheckTripIds.push(tripId);
            console.log(
              "[expire-offers] Search TTL elapsed; expire RPC deferred:",
              tripId,
            );
          }
        } else if (
          isStaleTripRebroadcastCandidate({
            dispatch_status: (trip.dispatch_status as string | null) ?? null,
            current_broadcast_round: currentRound,
            max_broadcast_rounds: maxRounds,
            pending_offer_count: 0,
            max_existing_offer_round: Number.isFinite(maxExistingOfferRound)
              ? maxExistingOfferRound
              : 0,
            searching_expires_at: searchingExpiresAt,
          })
        ) {
          tripsToRebroadcast.push(tripId);
          workUnits.stale_trip += 1;
        } else if (currentRound >= maxRounds || maxExistingOfferRound >= maxRounds) {
          // SSOT: expire_trip_when_search_exhausted. Scheduled handover must not
          // use instant created_at TTL even if waves look exhausted.
          if (isScheduledInstantConversionPending(trip)) {
            searchWindowRecheckTripIds.push(tripId);
            console.log("[expire-offers] Scheduled handover pending; skip expire:", tripId);
            workUnits.stale_trip += 1;
          } else {
            const { expired, rpcError: expireErr } =
              await expireTripWhenSearchExhaustedAndNotifyCustomer(supabase, {
                tripId,
                passengerId: (trip as { passenger_id?: string | null }).passenger_id ?? null,
              });
            workUnits.stale_trip += 1;
            if (expireErr) {
              console.warn("[expire-offers] expire_trip_when_search_exhausted failed:", tripId, expireErr);
            } else if (expired === true) {
              console.log("[expire-offers] trip_expired_after_final_wave", {
                trip_id: tripId,
                current_broadcast_round: currentRound,
                max_broadcast_rounds: maxRounds,
              });
            } else {
              searchWindowRecheckTripIds.push(tripId);
              console.log("[expire-offers] Max waves done; customer search window still active:", tripId);
            }
          }
        }
      }
    }

    // 3. Trigger rebroadcast — one invoke per trip; offer_expired reason for expiry sweep
    const offerExpiryWaveEnabled = isOfferExpiryWaveEnabled();
    if (!offerExpiryWaveEnabled && tripsFromRpc.length > 0) {
      console.warn(
        "[expire-offers] DISPATCH_OFFER_EXPIRY_WAVE_ENABLED=false — skipping RPC expiry rebroadcast",
        { trips_skipped: tripsFromRpc.length },
      );
    }

    const stuckVehicleTypeSelectedTripIds = await filterTripIdsExcludingTerminal(
      supabase,
      await findStuckVehicleTypeSelectedTrips(supabase),
    );
    if (stuckVehicleTypeSelectedTripIds.length > 0) {
      console.log("[expire-offers] vehicle_type_selected_stuck_recovery", {
        trip_ids: stuckVehicleTypeSelectedTripIds,
        count: stuckVehicleTypeSelectedTripIds.length,
      });
    }

    const rebroadcastInvocations = offerExpiryWaveEnabled
      ? buildRebroadcastInvocations(
        tripsNeedingRebroadcast,
        tripsToRebroadcast,
        searchWindowRecheckTripIds,
      )
      : buildRebroadcastInvocations([], tripsToRebroadcast, searchWindowRecheckTripIds);

    const coveredTripIds = new Set(rebroadcastInvocations.map((invocation) => invocation.tripId));
    const stuckInvocations = buildVehicleTypeSelectedStuckInvocations(
      stuckVehicleTypeSelectedTripIds.filter((tripId) => !coveredTripIds.has(tripId)),
    );
    let allRebroadcastInvocations = [...rebroadcastInvocations, ...stuckInvocations];
    // B1: if budget spent or fence lost, defer rebroadcast to the next lease (≤ one cron tick).
    if (await shouldStopNewMutationUnits()) {
      allRebroadcastInvocations = [];
    }
    const rebroadcastConcurrency = resolveExpireOffersRebroadcastConcurrency();

    stages.mark("stale_trip_scan_end");
    // Bounded parallel next-wave invokes (default 8). Same per-trip policy +
    // service-role body as the previous serial loop — only drain latency changes.
    stages.mark("rebroadcast_start");
    const rebroadcastResults = allRebroadcastInvocations.length === 0
      ? []
      : await runExpireOffersRebroadcastBatch({
        supabase,
        supabaseUrl,
        serviceRoleKey: supabaseKey,
        invocations: allRebroadcastInvocations,
        concurrency: rebroadcastConcurrency,
        loadDispatchTripContext,
      });
    workUnits.rebroadcast += rebroadcastResults.filter((r) => r.success).length;
    stages.mark("rebroadcast_end");
    stages.mark("edge_response");

    const durationMs = elapsed();
    const stageSnapshot = stages.snapshot();
    const budgetExhausted = budget.wasExhausted();
    finishEdgeRequestLog("expire-offers", durationMs, {
      request_id: requestId,
      success: true,
      expired_offers: expiredCount,
      trips_rebroadcast: rebroadcastResults.filter((r) => r.success).length,
      cold_start_hint: coldStartHint,
      stages_ms: stageSnapshot,
      overlap_skipped: false,
      single_flight: singleFlightEnabled,
      lease_ms: leaseMs,
      budget_ms: budgetMs,
      budget_exhausted: budgetExhausted,
      stale_fenced: staleFenced,
      fence_lost_reason: fenceLostReason,
      session_fence: sessionFenceHeld,
      work_units: workUnits,
      slow_path: durationMs >= 2000,
    });
    return successResponse({
      success: true,
      overlap_skipped: false,
      expired_offers: expiredCount,
      trips_rebroadcast: rebroadcastResults.filter(r => r.success).length,
      trips_expired: (staleTrips || []).length - tripsToRebroadcast.length,
      duration_ms: durationMs,
      request_id: requestId,
      stages_ms: stageSnapshot,
      cold_start_hint: coldStartHint,
      single_flight: singleFlightEnabled,
      lease_ms: leaseMs,
      budget_ms: budgetMs,
      budget_exhausted: budgetExhausted,
      stale_fenced: staleFenced,
      fence_lost_reason: fenceLostReason,
      session_fence: sessionFenceHeld,
      work_units: workUnits,
      details: {
        rebroadcast_concurrency: rebroadcastConcurrency,
        rebroadcast_results: rebroadcastResults,
        stuck_vehicle_type_selected_trips: stuckVehicleTypeSelectedTripIds,
      },
    });

  } catch (error) {
    console.error("[expire-offers] Error:", error);
    stages.mark("edge_error");
    finishEdgeRequestLog("expire-offers", elapsed(), {
      request_id: requestId,
      success: false,
      error: String(error),
      cold_start_hint: coldStartHint,
      stages_ms: stages.snapshot(),
      single_flight: singleFlightEnabled,
      budget_exhausted: budget.wasExhausted(),
      stale_fenced: staleFenced,
      fence_lost_reason: fenceLostReason,
      session_fence: sessionFenceHeld,
      work_units: workUnits,
    });
    return errorResponse("INTERNAL_ERROR", String(error), 500);
  } finally {
    // Release session advisory first so peers can enter only after this worker exits CS.
    if (sessionFenceRelease) {
      try {
        await sessionFenceRelease();
      } catch (fenceErr) {
        console.warn("[expire-offers] session fence release failed (connection drop also unlocks):", fenceErr);
      }
      sessionFenceRelease = null;
      sessionFenceHeld = false;
    }
    // Ownership-safe durable release: no-op if TTL reclaim already handed the lease to another owner.
    if (leaseOwner) {
      try {
        const supabaseUrl = Deno.env.get("SUPABASE_URL");
        const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
        if (supabaseUrl && supabaseKey) {
          const releaseClient = createClient(supabaseUrl, supabaseKey);
          await releaseExpireOffersLease(releaseClient, leaseOwner);
        }
      } catch (releaseErr) {
        console.warn("[expire-offers] lease release failed (TTL reclaim remains safe):", releaseErr);
      }
    }
  }
});
