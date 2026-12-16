/**
 * Phase 5 — confirmed-driver JIT monitor + departure acknowledgement pass.
 *
 * Default: arm_ack (45s Heading to Pickup / Cancel) — never stamps driver_en_route without ack.
 * jit_auto_activate_enabled hard-locked false.
 * Offline/stale: still arm so driver can reconnect within countdown — no premature rescue.
 * Compatible active journey: defer arm; infeasible → conflict rematch (never interrupt passenger).
 * Reuses exclusive ride_offers insert for urgent audible NEW_RIDE_OFFER (OTA-compatible).
 */

import type { AnySupabaseClient } from "../../_shared/supabaseClientTypes.ts";
import {
  isScheduledActivationDue,
  type ScheduledActivationConfig,
} from "../../_shared/scheduledActivationSSOT.ts";
import {
  buildJitEtaSourceAttribution,
  buildJitPostponeEvidenceKey,
  classifyDriverAvailabilityForJit,
  decideConfirmedScheduledActivation,
  effectiveJitPlanningHorizonMinutes,
  expectedPostponeConfirmSamplesForCas,
  isWithinJitPlanningHorizon,
  readStickyPostponePending,
  resolveAdaptivePostponeFlagOffRollback,
  resolveScheduledJitActivationConfig,
  SCHEDULED_JIT_POSTPONE_MIN_CONFIRM_GAP_MS,
  shouldArmAfterFreshDeadlineRead,
  shouldEmitAdaptiveDeadlineAudit,
  validateJitEtaMinutes,
  type ScheduledJitActivationConfig,
} from "../../_shared/scheduledJitActivationSSOT.ts";
import {
  buildDepartureAckArmPatch,
  buildExclusiveActivationArmPatch,
  isAlreadyConfirmedActivated,
} from "./scheduledConfirmedActivationSSOT.ts";
import { computeDepartureAckDeadlineMs } from "../../_shared/scheduledDepartureAckSSOT.ts";
import {
  normalizeCapabilityList,
  resolveDepartureAckCapabilityConfig,
  resolveDepartureAckExecutionModeForDriver,
  type DriverClientCapabilitySnapshot,
} from "../../_shared/scheduledDepartureAckCapabilitySSOT.ts";
import {
  buildJitEtaUnresolvedOpsAlert,
  buildJitMonitorPersistPatch,
  buildJitPostponePendingFields,
  buildLastKnownConservativeSample,
  evaluateJitDriverLocationFreshness,
  loadRecentDriverToPickupRouteSample,
  resolveJitDriverToPickupEta,
} from "./scheduledJitEtaMonitorSSOT.ts";
import {
  buildJitLateRiskOpsAlert,
  buildJitLocationReadinessOpsAlert,
  buildScheduledJitLocationReadinessPushBody,
  resolvePickupAwareJitDeadline,
  shouldEscalateScheduledLocationReadiness,
  shouldSendJitLocationReadinessPush,
  SCHEDULED_JIT_FALLBACK_DEFAULTS,
} from "./scheduledJitPickupAwareFallbackSSOT.ts";
import {
  activeJourneyThreatensScheduledCommitment,
  evaluateScheduledCommitmentFeasibility,
} from "../../_shared/scheduledCommitmentFeasibilitySSOT.ts";
import { assertPaymentGate, PaymentGateError } from "../../_shared/paymentGate.ts";
import { resolvePaymentGateBlockedTrip } from "../../_shared/paymentGateBlockedResolutionSSOT.ts";
import { assertAirportPricingReady } from "../../_shared/scheduledMarketplaceHoldSSOT.ts";
import { evaluateConfirmedDriverExclusiveEligibility } from "../../_shared/scheduledActivationExclusiveRescue.ts";
import {
  buildExclusiveActivationOfferSnapshot,
  decideTechnicalActivationFailureAction,
  resolveActivationGrossPenceForPreview,
  resolveExclusiveActivationDriverNetPence,
  SCHEDULED_ACTIVATION_EXCLUSIVE_REASON,
} from "../../_shared/scheduledActivationExclusiveSSOT.ts";
import { isTripTerminalForDispatch, TERMINAL_TRIP_STATUS_POSTGREST_LIST } from "../../_shared/tripTerminalDispatch.ts";
import { estimateEtaMinutes } from "../../_shared/scheduledDispatchConfig.ts";
import { upsertScheduledJitOpsAlert } from "./scheduledJitOpsAlertSSOT.ts";

export type JitPassTrip = {
  id: string;
  scheduled_at: string;
  scheduled_status: string | null;
  status: string | null;
  confirmed_driver_id: string | null;
  driver_id: string | null;
  pickup_latitude: number | null;
  pickup_longitude: number | null;
  estimated_duration_minutes?: number | null;
  driver_checked_in_at?: string | null;
  scheduled_hold_reason?: string | null;
  scheduled_jit_activate_at?: string | null;
  scheduled_jit_basis_scheduled_at?: string | null;
  scheduled_jit_eta_minutes?: number | null;
  scheduled_jit_eta_spike_samples?: number | null;
  scheduled_jit_postpone_candidate_at?: string | null;
  scheduled_jit_postpone_confirm_samples?: number | null;
  scheduled_jit_postpone_evidence_key?: string | null;
  scheduled_jit_postpone_observed_at?: string | null;
  scheduled_jit_pre_postpone_activate_at?: string | null;
  scheduled_jit_activated_at?: string | null;
  scheduled_ack_status?: string | null;
  scheduled_ack_deadline_at?: string | null;
  scheduled_ack_armed_at?: string | null;
  broadcast_enabled?: boolean | null;
  airport_charge_pence?: number | null;
  passenger_id?: string | null;
  pickup_address?: string | null;
  service_area_id?: string | null;
  currency_code?: string | null;
  currency?: string | null;
  [key: string]: unknown;
};

async function loadDriverPresenceSnapshot(
  supabase: AnySupabaseClient,
  driverId: string,
  nowMs: number,
  presenceMaxAgeSeconds: number | null,
): Promise<{
  freshness: ReturnType<typeof evaluateJitDriverLocationFreshness>;
  currentTripId: string | null;
  firstName: string | null;
  presenceStatus: string | null;
  gpsSampleAtMs: number | null;
}> {
  const { data: driver } = await supabase
    .from("drivers")
    .select(
      "id, current_lat, current_lng, current_trip_id, first_name, last_gps_sample_at",
    )
    .eq("id", driverId)
    .maybeSingle();

  const { data: presence } = await supabase
    .from("driver_presence")
    .select(
      "lat, lng, last_heartbeat_at, last_location_at, last_gps_sample_at, status",
    )
    .eq("driver_id", driverId)
    .maybeSingle();

  const lat = Number(presence?.lat ?? driver?.current_lat);
  const lng = Number(presence?.lng ?? driver?.current_lng);
  const hb = Date.parse(String(presence?.last_heartbeat_at ?? ""));
  const gps = Date.parse(
    String(
      presence?.last_gps_sample_at ??
        driver?.last_gps_sample_at ??
        presence?.last_location_at ??
        "",
    ),
  );

  return {
    freshness: evaluateJitDriverLocationFreshness({
      lat: Number.isFinite(lat) ? lat : null,
      lng: Number.isFinite(lng) ? lng : null,
      gpsSampleAtMs: Number.isFinite(gps) ? gps : null,
      heartbeatAtMs: Number.isFinite(hb) ? hb : null,
      nowMs,
      presenceMaxAgeSeconds,
      lastKnownMaxAgeSeconds: SCHEDULED_JIT_FALLBACK_DEFAULTS.lastKnownMaxAgeSeconds,
    }),
    currentTripId: driver?.current_trip_id ? String(driver.current_trip_id) : null,
    firstName: driver?.first_name ? String(driver.first_name) : null,
    presenceStatus: presence?.status != null ? String(presence.status) : null,
    gpsSampleAtMs: Number.isFinite(gps) ? gps : null,
  };
}

async function estimateRemainingActiveMinutes(
  supabase: AnySupabaseClient,
  activeTripId: string | null,
  nowMs: number,
): Promise<number> {
  if (!activeTripId) return 0;
  const { data: active } = await supabase
    .from("trips")
    .select(
      "id, status, estimated_duration_minutes, started_at",
    )
    .eq("id", activeTripId)
    .maybeSingle();
  if (!active) return 0;
  const status = String(active.status ?? "").toLowerCase();
  if (["completed", "cancelled", "customer_cancelled", "driver_cancelled", "no_show", "expired"].includes(status)) {
    return 0;
  }
  const dur = Number(active.estimated_duration_minutes);
  if (Number.isFinite(dur) && dur > 0) {
    const started = Date.parse(String(active.started_at ?? ""));
    if (Number.isFinite(started)) {
      const elapsedMin = Math.max(0, (nowMs - started) / 60_000);
      return Math.max(5, Math.ceil(dur - elapsedMin));
    }
    return Math.max(5, Math.ceil(dur));
  }
  return 30;
}

export async function runConfirmedJitActivationPass(input: {
  supabase: AnySupabaseClient;
  trips: JitPassTrip[];
  now: Date;
  nowMs: number;
  activationConfig: ScheduledActivationConfig;
  jitConfig: ScheduledJitActivationConfig;
  presenceMaxAgeSeconds: number | null;
  lockedDriverResponseMinutes: number;
  maxFindDriverMinutes: number;
  supabaseUrl: string;
  supabaseServiceKey: string;
  releaseAndRebroadcast: (args: {
    trip: JitPassTrip;
    reason: string;
    now: Date;
    nowMs: number;
    supabaseUrl: string;
    supabaseServiceKey: string;
    urgent: boolean;
    maxFindDriverMinutes: number;
    excludeDriverId: string | null;
    offerPresented?: boolean;
  }) => Promise<void>;
  logSnapshot: (args: {
    tripId: string;
    action: string;
    stage: "considered" | "offer_inserted";
    driverId?: string | null;
    metadata?: Record<string, unknown>;
  }) => Promise<void>;
}): Promise<{ activated: number; armed: number; monitored: number; rescued: number }> {
  const {
    supabase,
    trips,
    now,
    nowMs,
    activationConfig,
    jitConfig,
    presenceMaxAgeSeconds,
    lockedDriverResponseMinutes,
    maxFindDriverMinutes,
    supabaseUrl,
    supabaseServiceKey,
  } = input;

  // Global flag alone is insufficient — per-driver capability decides arm_ack vs ack_nro.
  const capabilityConfig = resolveDepartureAckCapabilityConfig({
    scheduled_departure_ack_enabled: jitConfig.departureAckEnabled,
    scheduled_departure_ack_capability_key: jitConfig.departureAckCapabilityKey,
    scheduled_departure_ack_min_app_version: jitConfig.departureAckMinAppVersion,
  });
  let activated = 0;
  let armed = 0;
  let monitored = 0;
  let rescued = 0;

  for (const trip of trips) {
    try {
    if (isTripTerminalForDispatch(trip as any)) continue;
    if (!trip.pickup_latitude || !trip.pickup_longitude) continue;
    const confirmedDriverId = String(trip.confirmed_driver_id ?? "").trim();
    if (!confirmedDriverId) continue;

    if (
      isAlreadyConfirmedActivated({
        scheduledStatus: trip.scheduled_status,
        tripStatus: trip.status,
        driverId: trip.driver_id,
        confirmedDriverId,
      })
    ) {
      continue;
    }

    // Already armed — STEP 1a / expire-offers owns rescue; do not re-arm every minute.
    if (String(trip.scheduled_status) === "awaiting_activation_accept") {
      continue;
    }

    const holdReason = String(trip.scheduled_hold_reason ?? "").trim().toLowerCase();
    const intentionallyHeld =
      holdReason === "admin_exceptional" ||
      holdReason === "manual" ||
      String(trip.scheduled_status ?? "").toLowerCase() === "admin_held";

    const fixedDue = isScheduledActivationDue({
      scheduledAt: trip.scheduled_at,
      estimatedDurationMinutes: trip.estimated_duration_minutes,
      config: activationConfig,
      nowMs,
    });

    const presence = await loadDriverPresenceSnapshot(
      supabase,
      confirmedDriverId,
      nowMs,
      presenceMaxAgeSeconds,
    );

    let jitDeadlineMs: number | null = null;
    let jitKind = "jit";
    let etaSource = "none";
    let routingFailedWithFresh = false;
    let resolvedEtaMinutes: number | null = null;

    const lastKnownEta = Number(trip.scheduled_jit_eta_minutes);
    const horizonMinutes = effectiveJitPlanningHorizonMinutes({
      config: jitConfig,
      lastKnownEtaMinutes: Number.isFinite(lastKnownEta) ? lastKnownEta : null,
      fixedLongActivationMinutes:
        activationConfig.longActivationMinutesBeforePickup,
    });
    const withinHorizon = isWithinJitPlanningHorizon({
      nowMs,
      scheduledAtMs: fixedDue.pickupMs,
      planningHorizonMinutes: horizonMinutes,
    });

    const prevDeadlineMs = trip.scheduled_jit_activate_at
      ? Date.parse(String(trip.scheduled_jit_activate_at))
      : NaN;

    let freshRouteEtaMinutes: number | null = null;
    let etaFailReason: string | null = null;
    let roadEtaMinutes: number | null = null;
    let roadSource: "route_cache" | "haversine_fallback" | "none" = "none";
    let havEtaMinutes: number | null = null;
    let originDriftMeters: number | null = null;
    let routeAgeSeconds: number | null = null;
    let etaFallbackReason: string | null = null;

    if (withinHorizon) {
      const eta = await resolveJitDriverToPickupEta({
        supabase,
        tripId: trip.id,
        pickupLat: Number(trip.pickup_latitude),
        pickupLng: Number(trip.pickup_longitude),
        freshness: presence.freshness,
      });
      originDriftMeters = eta.originDriftMeters ?? null;
      routeAgeSeconds = eta.routeAgeSeconds ?? null;

      havEtaMinutes = presence.freshness.fresh &&
          presence.freshness.lat != null &&
          presence.freshness.lng != null
        ? estimateEtaMinutes(
          presence.freshness.lat,
          presence.freshness.lng,
          trip.pickup_latitude,
          trip.pickup_longitude,
        )
        : null;

      if (eta.ok && eta.source === "route_cache") {
        // Authoritative road ETA only — never promote haversine to route_fresh.
        roadEtaMinutes = eta.etaMinutes;
        roadSource = "route_cache";
        const validated = validateJitEtaMinutes({
          proposedEtaMinutes: eta.etaMinutes,
          previousEtaMinutes: Number.isFinite(lastKnownEta) ? lastKnownEta : null,
          haversineEtaMinutes: havEtaMinutes,
          consecutiveElevatedSamples: Number(trip.scheduled_jit_eta_spike_samples) || 0,
          config: jitConfig,
        });
        if (!validated.rejectedInvalid) {
          freshRouteEtaMinutes = validated.acceptedEtaMinutes;
          monitored++;
        } else {
          etaFailReason = "invalid_road_eta";
          etaFallbackReason = "invalid_road_eta";
        }
        if (validated.rejectedSpike) {
          await supabase
            .from("trips")
            .update({
              scheduled_jit_eta_spike_samples: validated.consecutiveElevatedSamples,
              updated_at: now.toISOString(),
            })
            .eq("id", trip.id)
            .is("driver_id", null);
        }
      } else if (eta.ok && eta.source === "haversine_fallback") {
        // Fallback only — lastKnown / degraded tiers may use haversine; never route_fresh.
        roadEtaMinutes = eta.etaMinutes;
        roadSource = "haversine_fallback";
        etaFallbackReason = "routing_failed_haversine";
        etaFailReason = "routing_failed_haversine";
        if (presence.freshness.fresh) routingFailedWithFresh = true;
        monitored++;
      } else {
        if (presence.freshness.fresh) routingFailedWithFresh = true;
        etaFailReason = eta.ok === false ? eta.reason : "routing_failed";
        etaFallbackReason = etaFailReason;
      }
    } else {
      etaFailReason = "outside_horizon";
      etaFallbackReason = "outside_horizon";
    }

    const recentRoute = withinHorizon
      ? await loadRecentDriverToPickupRouteSample(
        supabase,
        trip.id,
        confirmedDriverId,
      )
      : null;
    const lastKnown = buildLastKnownConservativeSample({
      freshness: presence.freshness,
      pickupLat: Number(trip.pickup_latitude),
      pickupLng: Number(trip.pickup_longitude),
      gpsMeasuredAtMs: presence.gpsSampleAtMs,
    });

    // Reconcile sticky (incl. adaptive postpone) BEFORE due evaluation.
    // route_cache source = valid unexpired cache HIT *or* fresh Google MISS upsert
    // (getRouteWithCache). Never haversine / degraded / expired-only tier C.
    const routeAgeOk =
      routeAgeSeconds == null ||
      (Number.isFinite(routeAgeSeconds) &&
        routeAgeSeconds >= 0 &&
        routeAgeSeconds <= SCHEDULED_JIT_FALLBACK_DEFAULTS.recentRouteMaxAgeSeconds);
    const postponeEvidenceReliable =
      presence.freshness.fresh === true &&
      roadSource === "route_cache" &&
      freshRouteEtaMinutes != null &&
      routeAgeOk;
    const adaptiveFlagOn = jitConfig.adaptivePostponeEnabled === true;
    const postponeEvidenceKey = buildJitPostponeEvidenceKey({
      tripId: trip.id,
      confirmedDriverId,
      pickupLat: Number(trip.pickup_latitude),
      pickupLng: Number(trip.pickup_longitude),
      basisScheduledAtMs: fixedDue.pickupMs,
    });
    const pendingPostpone = readStickyPostponePending({
      candidateAtIso: trip.scheduled_jit_postpone_candidate_at,
      confirmSamples: trip.scheduled_jit_postpone_confirm_samples,
      evidenceKey: trip.scheduled_jit_postpone_evidence_key,
      observedAtIso: trip.scheduled_jit_postpone_observed_at,
    });
    const prePostponeMs = trip.scheduled_jit_pre_postpone_activate_at
      ? Date.parse(String(trip.scheduled_jit_pre_postpone_activate_at))
      : NaN;
    const flagRollback = resolveAdaptivePostponeFlagOffRollback({
      adaptivePostponeEnabled: adaptiveFlagOn,
      currentDeadlineMs: Number.isFinite(prevDeadlineMs) ? prevDeadlineMs : null,
      prePostponeDeadlineMs: Number.isFinite(prePostponeMs) ? prePostponeMs : null,
      hadPendingPostpone: pendingPostpone != null,
    });

    // Flag OFF rollback: restore pre-postpone sticky before due evaluation.
    let workingPrevDeadlineMs = Number.isFinite(prevDeadlineMs) ? prevDeadlineMs : null;
    if (flagRollback.shouldRestore && flagRollback.restoreDeadlineMs != null) {
      workingPrevDeadlineMs = flagRollback.restoreDeadlineMs;
      const prevActivateIso = trip.scheduled_jit_activate_at
        ? String(trip.scheduled_jit_activate_at)
        : null;
      let rollbackQuery = supabase
        .from("trips")
        .update({
          scheduled_jit_activate_at: new Date(flagRollback.restoreDeadlineMs).toISOString(),
          scheduled_jit_pre_postpone_activate_at: null,
          ...buildJitPostponePendingFields(null),
          updated_at: now.toISOString(),
        })
        .eq("id", trip.id)
        .is("driver_id", null)
        .is("scheduled_jit_activated_at", null)
        .in("scheduled_status", [
          "scheduled",
          "driver_assigned",
          "scheduled_committed",
        ]);
      if (prevActivateIso) {
        rollbackQuery = rollbackQuery.eq("scheduled_jit_activate_at", prevActivateIso);
      }
      await rollbackQuery;
      console.log("SCHEDULED_JIT_ADAPTIVE_DEADLINE", {
        trip_id: trip.id,
        driver_id: confirmedDriverId,
        reason: "flag_off_rollback",
        previous_deadline_iso: Number.isFinite(prevDeadlineMs)
          ? new Date(prevDeadlineMs as number).toISOString()
          : null,
        reconciled_deadline_iso: new Date(flagRollback.restoreDeadlineMs).toISOString(),
        pending_candidate_iso: null,
        pending_samples: 0,
        eta_minutes: null,
      });
    } else if (flagRollback.clearPending) {
      await supabase
        .from("trips")
        .update({
          ...buildJitPostponePendingFields(null),
          updated_at: now.toISOString(),
        })
        .eq("id", trip.id)
        .is("driver_id", null)
        .in("scheduled_status", [
          "scheduled",
          "driver_assigned",
          "scheduled_committed",
        ]);
    }

    // Pass already skips awaiting_activation_accept / activated; keep gate explicit.
    const lifecycleAllowsPostpone =
      String(trip.scheduled_status ?? "").toLowerCase() !== "awaiting_activation_accept" &&
      !trip.scheduled_jit_activated_at &&
      !trip.scheduled_ack_armed_at &&
      !trip.driver_id;

    const aware = resolvePickupAwareJitDeadline({
      nowMs,
      scheduledAtMs: fixedDue.pickupMs,
      jitConfig,
      freshRouteEtaMinutes,
      stickyActivateAtIso: workingPrevDeadlineMs != null
        ? new Date(workingPrevDeadlineMs).toISOString()
        : trip.scheduled_jit_activate_at,
      stickyBasisScheduledAtIso: trip.scheduled_jit_basis_scheduled_at,
      evaluatingConfirmedDriverId: confirmedDriverId,
      tripConfirmedDriverId: trip.confirmed_driver_id,
      recentRoute,
      currentDriverLat: presence.freshness.lat,
      currentDriverLng: presence.freshness.lng,
      lastKnown,
      previousDeadlineMs: workingPrevDeadlineMs,
      // Flag OFF → earlier-only (allowPostpone false).
      allowPostpone: adaptiveFlagOn && postponeEvidenceReliable,
      postponeEvidenceReliable,
      lifecycleAllowsPostpone,
      identityUnchanged: true,
      postponeEvidenceKey,
      pendingPostpone: adaptiveFlagOn ? pendingPostpone : null,
    });

    jitDeadlineMs = aware.deadlineMs;
    jitKind = aware.kind;
    // Never label haversine as route_fresh (Bug #29).
    const tierLabel =
      aware.tier === "route_fresh" && roadSource !== "route_cache"
        ? "last_known_conservative"
        : aware.tier;
    etaSource = buildJitEtaSourceAttribution({
      tierReason: `${tierLabel}:${aware.reason}`,
      roadEtaMinutes,
      selectedEtaMinutes: aware.etaMinutes,
      haversineEtaMinutes: havEtaMinutes,
      roadSource,
      gpsFresh: presence.freshness.fresh,
      gpsAgeSeconds: presence.freshness.gpsAgeSeconds,
      routeAgeSeconds,
      originDriftMeters,
      fallbackReason: etaFallbackReason,
    });
    resolvedEtaMinutes = aware.etaMinutes;

    if (shouldEmitAdaptiveDeadlineAudit(aware.stickyReason)) {
      console.log("SCHEDULED_JIT_ADAPTIVE_DEADLINE", {
        trip_id: trip.id,
        driver_id: confirmedDriverId,
        reason: aware.stickyReason,
        adaptive_flag: adaptiveFlagOn,
        previous_deadline_iso: workingPrevDeadlineMs != null
          ? new Date(workingPrevDeadlineMs).toISOString()
          : null,
        reconciled_deadline_iso: new Date(aware.deadlineMs).toISOString(),
        pending_candidate_iso: aware.pendingPostpone
          ? new Date(aware.pendingPostpone.candidateDeadlineMs).toISOString()
          : null,
        pending_samples: aware.pendingPostpone?.confirmSamples ?? 0,
        eta_minutes: aware.etaMinutes,
        road_source: roadSource,
      });
    }

    const deadlineChanged =
      workingPrevDeadlineMs == null ||
      !Number.isFinite(workingPrevDeadlineMs) ||
      Math.abs(workingPrevDeadlineMs - aware.deadlineMs) >= 1_000;

    const shouldPersist =
      aware.tier === "route_fresh" ||
      aware.tier === "route_recent" ||
      aware.tier === "last_known_conservative" ||
      (aware.tier === "degraded_unknown" &&
        (workingPrevDeadlineMs == null ||
          !Number.isFinite(workingPrevDeadlineMs) ||
          aware.deadlineMs < workingPrevDeadlineMs));

    // Confirmation-state writes only on material pending / postpone / clear —
    // never on every blocked-unreliable tick.
    const shouldPersistPostponeState =
      aware.tier === "route_fresh" &&
      (aware.stickyReason === "postpone_pending" ||
        aware.stickyReason === "postponed" ||
        aware.stickyReason === "postpone_reset" ||
        aware.stickyReason === "pulled_earlier");

    if ((shouldPersist || shouldPersistPostponeState) && aware.tier !== "sticky") {
      const persistEta = aware.etaMinutes ??
        (Number.isFinite(lastKnownEta) ? lastKnownEta : null);
      const prevActivateIso = workingPrevDeadlineMs != null
        ? new Date(workingPrevDeadlineMs).toISOString()
        : (trip.scheduled_jit_activate_at
          ? String(trip.scheduled_jit_activate_at)
          : null);
      const expectedSamples = expectedPostponeConfirmSamplesForCas({
        reason: aware.stickyReason ?? "unchanged",
        pendingBefore: pendingPostpone,
      });
      const stampPrePostpone =
        aware.stickyReason === "postponed" &&
        workingPrevDeadlineMs != null &&
        !Number.isFinite(prePostponeMs);
      const clearPrePostpone =
        aware.stickyReason === "pulled_earlier" ||
        aware.stickyReason === "basis_reset";

      if (persistEta != null && Number.isFinite(persistEta)) {
        let persistQuery = supabase
          .from("trips")
          .update({
            ...buildJitMonitorPersistPatch({
              deadlineMs: aware.deadlineMs,
              etaMinutes: persistEta,
              kind: aware.kind,
              etaSource: etaSource,
              basisScheduledAtIso: trip.scheduled_at,
              nowIso: now.toISOString(),
              pendingPostpone: aware.pendingPostpone,
              prePostponeActivateAtIso: stampPrePostpone
                ? new Date(workingPrevDeadlineMs as number).toISOString()
                : undefined,
              clearPrePostpone,
              // Omit postpone columns when flag OFF so pre-migration Edge is safe.
              includePostponeFields: adaptiveFlagOn || shouldPersistPostponeState,
            }),
          })
          .eq("id", trip.id)
          .is("driver_id", null)
          .is("scheduled_jit_activated_at", null)
          .in("scheduled_status", [
            "scheduled",
            "driver_assigned",
            "scheduled_committed",
          ]);
        // CAS: deadline move and/or confirmation sample advance.
        if (prevActivateIso && deadlineChanged) {
          persistQuery = persistQuery.eq(
            "scheduled_jit_activate_at",
            prevActivateIso,
          );
        }
        if (expectedSamples != null) {
          persistQuery = persistQuery.eq(
            "scheduled_jit_postpone_confirm_samples",
            expectedSamples,
          );
        }
        // Second confirm: observation must be old enough (overlapping cron CAS).
        if (
          aware.stickyReason === "postponed" &&
          trip.scheduled_jit_postpone_observed_at
        ) {
          const maxObservedIso = new Date(
            nowMs - SCHEDULED_JIT_POSTPONE_MIN_CONFIRM_GAP_MS,
          ).toISOString();
          persistQuery = persistQuery.lte(
            "scheduled_jit_postpone_observed_at",
            maxObservedIso,
          );
        }
        await persistQuery;
      } else if (shouldPersistPostponeState) {
        let pendingQuery = supabase
          .from("trips")
          .update({
            ...buildJitPostponePendingFields(aware.pendingPostpone),
            updated_at: now.toISOString(),
          })
          .eq("id", trip.id)
          .is("driver_id", null)
          .is("scheduled_jit_activated_at", null)
          .in("scheduled_status", [
            "scheduled",
            "driver_assigned",
            "scheduled_committed",
          ]);
        if (prevActivateIso) {
          pendingQuery = pendingQuery.eq(
            "scheduled_jit_activate_at",
            prevActivateIso,
          );
        }
        if (expectedSamples != null) {
          pendingQuery = pendingQuery.eq(
            "scheduled_jit_postpone_confirm_samples",
            expectedSamples,
          );
        }
        if (
          aware.stickyReason === "postponed" &&
          trip.scheduled_jit_postpone_observed_at
        ) {
          const maxObservedIso = new Date(
            nowMs - SCHEDULED_JIT_POSTPONE_MIN_CONFIRM_GAP_MS,
          ).toISOString();
          pendingQuery = pendingQuery.lte(
            "scheduled_jit_postpone_observed_at",
            maxObservedIso,
          );
        }
        await pendingQuery;
      }
    }

    if (aware.tier === "sticky") {
      console.log("SCHEDULED_JIT_STICKY_DEADLINE_REUSED", {
        trip_id: trip.id,
        driver_id: confirmedDriverId,
        reason: aware.reason,
        eta_fail_reason: etaFailReason,
        freshness_reason: presence.freshness.reason,
        gps_age_seconds: presence.freshness.gpsAgeSeconds,
        deadline_iso: new Date(aware.deadlineMs).toISOString(),
      });
    }

    if (aware.tier === "degraded_unknown" || etaFailReason) {
      console.log("SCHEDULED_JIT_ETA_UNRESOLVED", {
        trip_id: trip.id,
        driver_id: confirmedDriverId,
        reason: etaFailReason ?? aware.reason,
        tier: aware.tier,
        freshness_reason: presence.freshness.reason,
        freshness_age_seconds: presence.freshness.ageSeconds,
        gps_age_seconds: presence.freshness.gpsAgeSeconds,
        presence_status: presence.presenceStatus,
        deadline_iso: new Date(aware.deadlineMs).toISOString(),
      });
      try {
        const alert = buildJitEtaUnresolvedOpsAlert({
          tripId: trip.id,
          driverId: confirmedDriverId,
          reason: etaFailReason ?? aware.reason,
          nowIso: now.toISOString(),
          tier: aware.tier,
        });
        await upsertScheduledJitOpsAlert(supabase, {
          fingerprint: alert.fingerprint,
          title: alert.title,
          related_trip_id: alert.related_trip_id,
          severity: "warning",
          metadata: {
            ...alert.metadata,
            freshness_reason: presence.freshness.reason,
            freshness_age_seconds: presence.freshness.ageSeconds,
            gps_age_seconds: presence.freshness.gpsAgeSeconds,
            presence_status: presence.presenceStatus,
          },
        });
      } catch (opsErr) {
        console.warn("[jit-activation] ops_alert upsert failed", opsErr);
      }
    }

    if (aware.lateRisk.cannotMeetTarget) {
      try {
        const lateAlert = buildJitLateRiskOpsAlert({
          tripId: trip.id,
          driverId: confirmedDriverId,
          nowIso: now.toISOString(),
          lateRisk: aware.lateRisk,
          etaMinutes: resolvedEtaMinutes,
          tier: aware.tier,
        });
        await upsertScheduledJitOpsAlert(supabase, {
          fingerprint: lateAlert.fingerprint,
          title: lateAlert.title,
          related_trip_id: lateAlert.related_trip_id,
          severity: "warning",
          metadata: lateAlert.metadata,
        });
      } catch (opsErr) {
        console.warn("[jit-activation] late-risk ops_alert upsert failed", opsErr);
      }
    }

    // Proactive location readiness (silent ops + optional silent push). Never
    // sends Heading to pickup / audible NEW_RIDE_OFFER.
    if (
      shouldEscalateScheduledLocationReadiness({
        nowMs,
        degradedDeadlineMs: aware.deadlineMs,
        hasStickyDeadline: Number.isFinite(prevDeadlineMs),
        gpsFreshForRouting: presence.freshness.fresh,
      })
    ) {
      try {
        const ready = buildJitLocationReadinessOpsAlert({
          tripId: trip.id,
          driverId: confirmedDriverId,
          reason: presence.freshness.reason,
          nowIso: now.toISOString(),
          degradedDeadlineIso: new Date(aware.deadlineMs).toISOString(),
          gpsAgeSeconds: presence.freshness.gpsAgeSeconds,
        });

        // Rate-limit FCM/APNs wakes using prior ops_alert metadata.last_push_at.
        // Ops visibility still upserts every escalate; push is capped.
        let lastPushAtMs: number | null = null;
        try {
          const { data: existingReady } = await supabase
            .from("ops_alerts")
            .select("metadata")
            .eq("fingerprint", ready.fingerprint)
            .maybeSingle();
          const rawLast =
            existingReady &&
            typeof existingReady === "object" &&
            existingReady.metadata &&
            typeof (existingReady.metadata as Record<string, unknown>)
              .last_push_at === "string"
              ? String(
                (existingReady.metadata as Record<string, unknown>)
                  .last_push_at,
              )
              : null;
          const parsedLast = rawLast ? Date.parse(rawLast) : NaN;
          lastPushAtMs = Number.isFinite(parsedLast) ? parsedLast : null;
        } catch {
          lastPushAtMs = null;
        }

        const sendPush = shouldSendJitLocationReadinessPush({
          nowMs,
          lastPushAtMs,
        });
        const metadata = {
          ...ready.metadata,
          ...(sendPush
            ? { last_push_at: now.toISOString(), push_attempted: true }
            : {
              last_push_at: lastPushAtMs != null
                ? new Date(lastPushAtMs).toISOString()
                : null,
              push_attempted: false,
              push_skipped_reason: "cooldown",
            }),
        };

        await upsertScheduledJitOpsAlert(supabase, {
          fingerprint: ready.fingerprint,
          title: ready.title,
          related_trip_id: ready.related_trip_id,
          severity: "warning",
          metadata,
        });

        if (sendPush) {
          // Best-effort silent data wake — no sound / no Heading copy.
          // OS may suppress; sticky/cached/degraded hierarchy remains authoritative.
          const pushBody = buildScheduledJitLocationReadinessPushBody({
            driverId: confirmedDriverId,
            tripId: trip.id,
          });
          void supabase.functions.invoke("send-driver-notification", {
            body: pushBody,
          }).catch((err: unknown) => {
            console.warn(
              "[jit-activation] location readiness push failed",
              err,
            );
          });
        }
      } catch (opsErr) {
        console.warn("[jit-activation] location readiness escalate failed", opsErr);
      }
    }

    const remaining = await estimateRemainingActiveMinutes(
      supabase,
      presence.currentTripId,
      nowMs,
    );
    const travelFromCompletion = (() => {
      if (
        presence.freshness.fresh &&
        presence.freshness.lat != null &&
        presence.freshness.lng != null
      ) {
        return estimateEtaMinutes(
          presence.freshness.lat,
          presence.freshness.lng,
          trip.pickup_latitude,
          trip.pickup_longitude,
        ) ?? 30;
      }
      return 30;
    })();

    const feasibility = evaluateScheduledCommitmentFeasibility({
      nowMs,
      remainingJourneyMinutes: remaining,
      travelToPickupEtaMinutes: travelFromCompletion,
      scheduledAtMs: fixedDue.pickupMs,
      config: jitConfig,
    });
    const threat = activeJourneyThreatensScheduledCommitment({
      hasActiveJourney: Boolean(presence.currentTripId),
      feasibility,
    });

    const availability = classifyDriverAvailabilityForJit({
      presenceStatus: presence.presenceStatus,
      locationFresh: presence.freshness.fresh,
      locationReason: presence.freshness.reason,
      hasActiveJourney: Boolean(presence.currentTripId),
      routingFailedWithFreshLocation: routingFailedWithFresh,
    });

    const capabilitySnapshot = await loadDriverClientCapabilitySnapshot(
      supabase,
      confirmedDriverId,
    );
    const executionMode = resolveDepartureAckExecutionModeForDriver({
      config: capabilityConfig,
      snapshot: capabilitySnapshot,
    });

    // Confirmed path always supplies a pickup-aware jitDeadlineMs (A–E).
    // fixedFallbackDue is forced false so T−11/T−30 cannot silently win.
    const decision = decideConfirmedScheduledActivation({
      nowMs,
      scheduledAtMs: fixedDue.pickupMs,
      jitDeadlineMs,
      fixedFallbackDue: false,
      fixedFallbackActivationAtMs: fixedDue.activationAtMs,
      fixedFallbackKind: fixedDue.kind,
      intentionallyHeld,
      holdReason,
      activeJourneyThreatensCommitment: threat.threatens,
      activeJourneyThreatReason: threat.reason ?? undefined,
      // Compatible active journey: retain assignment; reassess after dropoff.
      // Do not start 45s countdown while completing a compatible journey.
      deferForCompatibleActiveJourney:
        Boolean(presence.currentTripId) && feasibility.feasible && !threat.threatens,
      availabilityClass: availability,
      executionMode,
      departureAckCountdownSeconds: jitConfig.departureAckSeconds,
    });

    console.log("SCHEDULED_JIT_DEADLINE_RESOLVED", {
      trip_id: trip.id,
      driver_id: confirmedDriverId,
      eta_source: etaSource,
      jit_kind: jitKind,
      deadline_iso: jitDeadlineMs != null
        ? new Date(jitDeadlineMs).toISOString()
        : null,
      eta_minutes: resolvedEtaMinutes,
      freshness_reason: presence.freshness.reason,
      gps_age_seconds: presence.freshness.gpsAgeSeconds,
      presence_status: presence.presenceStatus,
      fixed_long_at: Number.isFinite(fixedDue.activationAtMs)
        ? new Date(fixedDue.activationAtMs).toISOString()
        : null,
      fixed_suppressed: true,
      execution_mode: executionMode,
    });
    // Diagnostic retained for Phase-5 source lock — fixedFallbackDue is forced
    // false above, so this path is unreachable in production JIT ticks.
    if ("source" in decision && decision.source === "fixed_fallback") {
      console.log("SCHEDULED_JIT_FIXED_FALLBACK_SELECTED", {
        trip_id: trip.id,
        driver_id: confirmedDriverId,
        kind: decision.kind,
        freshness_reason: presence.freshness.reason,
        presence_status: presence.presenceStatus,
      });
    }

    if (decision.action === "wait" || decision.action === "hold_skip") {
      // Overdue sticky/dynamic deadline still waiting = ops escalate (Bug #29).
      if (
        decision.action === "wait" &&
        Number.isFinite(decision.deadlineMs) &&
        nowMs - decision.deadlineMs >= 3 * 60_000
      ) {
        try {
          await upsertScheduledJitOpsAlert(supabase, {
            fingerprint: `scheduled_jit_overdue_unactivated:${trip.id}`,
            title: "Confirmed scheduled JIT overdue without activation",
            related_trip_id: trip.id,
            severity: "critical",
            description:
              "Confirmed scheduled booking past sticky JIT deadline without arming. Investigate dispatch health.",
            metadata: {
              deadline_iso: new Date(decision.deadlineMs).toISOString(),
              overdue_minutes: Math.round((nowMs - decision.deadlineMs) / 60_000),
              reason: decision.kind,
              confirmed_driver_id: confirmedDriverId,
              scheduled_status: trip.scheduled_status,
            },
          });
        } catch {
          /* best-effort */
        }
      }
      continue;
    }

    // Due for arm — escalate if already 2+ minutes past authoritative deadline.
    if (
      "deadlineMs" in decision &&
      Number.isFinite(decision.deadlineMs) &&
      nowMs - decision.deadlineMs >= 2 * 60_000
    ) {
      try {
        await upsertScheduledJitOpsAlert(supabase, {
          fingerprint: `scheduled_jit_overdue_unactivated:${trip.id}`,
          title: "Confirmed scheduled JIT overdue — arming now",
          related_trip_id: trip.id,
          severity: "critical",
          description:
            "Confirmed scheduled booking overdue; JIT pass is attempting departure-ack arm now.",
          metadata: {
            deadline_iso: new Date(decision.deadlineMs).toISOString(),
            overdue_minutes: Math.round((nowMs - decision.deadlineMs) / 60_000),
            decision_action: decision.action,
            confirmed_driver_id: confirmedDriverId,
          },
        });
      } catch {
        /* best-effort */
      }
    }

    // Only infeasible commitment (or explicit conflict) rescues — never premature
    // offline rescue before Phase 5 acknowledgement opportunity.
    if (decision.action === "conflict_rescue") {
      console.log("SCHEDULED_JIT_RESCUE", {
        trip_id: trip.id,
        driver_id: confirmedDriverId,
        action: decision.action,
        reason: decision.reason,
      });
      await input.releaseAndRebroadcast({
        trip,
        reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.ineligibleBypass,
        now,
        nowMs,
        supabaseUrl,
        supabaseServiceKey,
        urgent: true,
        maxFindDriverMinutes,
        excludeDriverId: confirmedDriverId,
      });
      rescued++;
      continue;
    }

    const scheduledAtMsRaw = Date.parse(trip.scheduled_at);
    const scheduledAtMs = Number.isFinite(scheduledAtMsRaw) ? scheduledAtMsRaw : null;

    const handleTechnicalActivationFailure = async (args: {
      stage:
        | "payment_gate_rpc"
        | "eligibility_rpc"
        | "net_preview"
        | "atomic_rpc"
        | "fallback_offer_insert";
      rescueReason: string;
      errorCode?: string | null;
      errorMessage?: string | null;
    }): Promise<"deferred" | "rescued"> => {
      const recoveryDecision = decideTechnicalActivationFailureAction({
        nowMs,
        deadlineMs: "deadlineMs" in decision ? decision.deadlineMs : Number.NaN,
        scheduledAtMs,
        technicalReason: args.rescueReason,
      });

      if (recoveryDecision.action === "defer_retry_preserve_driver") {
        console.error("SCHEDULED_JIT_ARM_TECHNICAL_RETRY", {
          trip_id: trip.id,
          driver_id: confirmedDriverId,
          stage: args.stage,
          error_code: args.errorCode ?? null,
          error_message: args.errorMessage ?? null,
          overdue_ms: recoveryDecision.overdueMs,
          time_to_pickup_ms: recoveryDecision.timeToPickupMs,
          confirmed_driver_retained: true,
          non_driver_fault: true,
        });
        await upsertScheduledJitOpsAlert(supabase, {
          fingerprint: `scheduled_jit_arm_technical_failure:${trip.id}`,
          title: "Scheduled JIT activation technical failure — confirmed driver retained for retry",
          related_trip_id: trip.id,
          severity: "critical",
          description:
            "Technical error while arming confirmed driver activation. Driver assignment retained and next cron sweep will retry automatically.",
          metadata: {
            confirmed_driver_id: confirmedDriverId,
            stage: args.stage,
            error_code: args.errorCode ?? null,
            error_message: args.errorMessage ?? null,
            overdue_ms: recoveryDecision.overdueMs,
            time_to_pickup_ms: recoveryDecision.timeToPickupMs,
            non_driver_fault: true,
            confirmed_driver_retained: true,
          },
        });
        await input.logSnapshot({
          tripId: trip.id,
          action: "activation_technical_retry_deferred",
          stage: "considered",
          driverId: confirmedDriverId,
          metadata: {
            activation_stage: args.stage,
            error_code: args.errorCode ?? null,
            error_message: args.errorMessage ?? null,
            overdue_ms: recoveryDecision.overdueMs,
            time_to_pickup_ms: recoveryDecision.timeToPickupMs,
            non_driver_fault: true,
            confirmed_driver_retained: true,
          },
        });
        return "deferred";
      }

      console.error("SCHEDULED_JIT_ARM_TECHNICAL_RESCUE_EXHAUSTED", {
        trip_id: trip.id,
        driver_id: confirmedDriverId,
        stage: args.stage,
        rescue_reason: args.rescueReason,
        error_code: args.errorCode ?? null,
        error_message: args.errorMessage ?? null,
        overdue_ms: recoveryDecision.overdueMs,
        time_to_pickup_ms: recoveryDecision.timeToPickupMs,
        non_driver_fault: true,
        exclude_driver: false,
      });
      await upsertScheduledJitOpsAlert(supabase, {
        fingerprint: `scheduled_jit_arm_technical_exhausted:${trip.id}`,
        title: "Scheduled JIT activation technical recovery exhausted — non-driver-fault rescue",
        related_trip_id: trip.id,
        severity: "critical",
        description:
          "Bounded technical recovery window exhausted before activation could arm. Converted via authoritative rescue policy with non-driver-fault classification and zero driver exclusion.",
        metadata: {
          confirmed_driver_id: confirmedDriverId,
          stage: args.stage,
          rescue_reason: args.rescueReason,
          error_code: args.errorCode ?? null,
          error_message: args.errorMessage ?? null,
          overdue_ms: recoveryDecision.overdueMs,
          time_to_pickup_ms: recoveryDecision.timeToPickupMs,
          non_driver_fault: true,
          exclude_driver: false,
        },
      });
      await input.releaseAndRebroadcast({
        trip,
        reason: args.rescueReason,
        now,
        nowMs,
        supabaseUrl,
        supabaseServiceKey,
        urgent: true,
        maxFindDriverMinutes,
        excludeDriverId: null,
        offerPresented: false,
      });
      rescued++;
      return "rescued";
    };

    // Shared gates before arm or activate
    try {
      await assertPaymentGate(supabase, trip.id);
    } catch (gateErr) {
      if (!(gateErr instanceof PaymentGateError)) {
        // Recoverable DB/RPC/network failure while checking payment gate —
        // retain confirmed driver & retry rather than falsely marking unpaid.
        await handleTechnicalActivationFailure({
          stage: "payment_gate_rpc",
          rescueReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.technicalFailureExhausted,
          errorCode: String((gateErr as { code?: string })?.code ?? "") || null,
          errorMessage: gateErr instanceof Error ? gateErr.message : String(gateErr),
        });
        continue;
      }
      const detail = gateErr.message;
      console.warn("[jit-activation] payment gate blocked", { trip_id: trip.id, detail });
      await supabase
        .from("trips")
        .update({
          scheduled_status: "payment_gate_blocked",
          updated_at: now.toISOString(),
        })
        .eq("id", trip.id);
      try {
        await resolvePaymentGateBlockedTrip(supabase, trip.id);
      } catch {
        /* best-effort */
      }
      continue;
    }

    const airportReady = assertAirportPricingReady({
      broadcastEnabled: trip.broadcast_enabled,
      airportChargePence: trip.airport_charge_pence as number | null | undefined,
      scheduledHoldReason: trip.scheduled_hold_reason,
    });
    if (!airportReady.ok) {
      await supabase
        .from("trips")
        .update({
          scheduled_status: "admin_held",
          scheduled_hold_reason: "airport_pricing",
          updated_at: now.toISOString(),
        })
        .eq("id", trip.id)
        .is("driver_id", null);
      continue;
    }

    const isDepartureAck = decision.action === "arm_ack";
    const eligibility = await evaluateConfirmedDriverExclusiveEligibility(supabase, {
      driverId: confirmedDriverId,
      tripId: trip.id,
      nowMs,
      allowOnTrip: Boolean(presence.currentTripId),
      // Phase 5: offline/stale still get acknowledgement opportunity.
      allowOfflineForDepartureAck: isDepartureAck || executionMode === "departure_ack",
    });
    if (!eligibility.eligible) {
      if (eligibility.technicalError) {
        // Transient DB/RPC failure during eligibility check — retain confirmed
        // driver and retry within bounded window rather than falsely excluding them.
        await handleTechnicalActivationFailure({
          stage: "eligibility_rpc",
          rescueReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.technicalFailureExhausted,
          errorCode: eligibility.errorCode ?? null,
          errorMessage: eligibility.errorMessage ?? eligibility.reason,
        });
        continue;
      }
      await input.releaseAndRebroadcast({
        trip,
        reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.ineligibleBypass,
        now,
        nowMs,
        supabaseUrl,
        supabaseServiceKey,
        urgent: true,
        maxFindDriverMinutes,
        excludeDriverId: confirmedDriverId,
      });
      rescued++;
      continue;
    }

    if (decision.action === "arm_ack" || decision.action === "arm_exclusive_nro") {
      // Re-read sticky deadline under concurrency: another worker may have
      // postponed activate_at after this pass decided "due" from a stale row.
      try {
        const { data: freshArmRow } = await supabase
          .from("trips")
          .select(
            "scheduled_jit_activate_at, scheduled_status, driver_id",
          )
          .eq("id", trip.id)
          .maybeSingle();
        const freshDeadlineMs = freshArmRow?.scheduled_jit_activate_at
          ? Date.parse(String(freshArmRow.scheduled_jit_activate_at))
          : NaN;
        const armGate = shouldArmAfterFreshDeadlineRead({
          nowMs,
          freshActivateAtMs: Number.isFinite(freshDeadlineMs) ? freshDeadlineMs : null,
          freshScheduledStatus: freshArmRow?.scheduled_status ?? null,
          freshDriverId: freshArmRow?.driver_id ?? null,
        });
        if (!armGate.allowArm) {
          console.log("SCHEDULED_JIT_ARM_SKIPPED_STALE_DEADLINE", {
            trip_id: trip.id,
            driver_id: confirmedDriverId,
            reason: armGate.reason,
            fresh_deadline_iso: Number.isFinite(freshDeadlineMs)
              ? new Date(freshDeadlineMs).toISOString()
              : null,
          });
          continue;
        }
      } catch (freshErr) {
        console.warn("SCHEDULED_JIT_ARM_FRESH_DEADLINE_READ_FAILED", {
          trip_id: trip.id,
          error: freshErr instanceof Error ? freshErr.message : String(freshErr),
        });
        // Fail closed on read error — retry next cron rather than arm on stale.
        continue;
      }

      const departureAck = decision.action === "arm_ack";
      const countdownSeconds = departureAck
        ? Math.max(
          1,
          Math.floor(
            (decision as { countdownSeconds?: number }).countdownSeconds ??
              jitConfig.departureAckSeconds,
          ),
        )
        : Math.max(1, Number(lockedDriverResponseMinutes ?? 3)) * 60;
      const ackNonce = crypto.randomUUID();

      let computedPreview: number | null = null;
      let netPreviewErrCode: string | null = null;
      let netPreviewErrMsg: string | null = null;
      const stampedNet = resolveExclusiveActivationDriverNetPence({ trip: trip as any });
      if (stampedNet == null) {
        const gross = resolveActivationGrossPenceForPreview(trip as any);
        if (gross != null && trip.service_area_id) {
          try {
            const { data: preview, error: previewErr } = await supabase.rpc(
              "compute_driver_net_preview_from_gross",
              {
                p_gross_pence: gross,
                p_driver_id: confirmedDriverId,
                p_service_area_id: trip.service_area_id,
                p_airport_charge_pence: Number(trip.airport_charge_pence ?? 0) || 0,
              },
            );
            if (previewErr) {
              netPreviewErrCode = String((previewErr as { code?: string })?.code ?? "") || null;
              netPreviewErrMsg = String(previewErr.message ?? "net_preview_rpc_error");
            } else {
              const n = Number(preview);
              computedPreview = Number.isFinite(n) && n > 0 ? Math.round(n) : null;
            }
          } catch (err) {
            netPreviewErrCode = "RPC_THROW";
            netPreviewErrMsg = err instanceof Error ? err.message : String(err);
          }
        }
      }
      const netPence = resolveExclusiveActivationDriverNetPence({
        trip: trip as any,
        computedPreviewPence: computedPreview,
      });
      if (netPence == null || netPence <= 0) {
        // Recoverable technical fare/net failure — retain confirmed driver within
        // bounded recovery window; only rescue as non-driver fault once exhausted.
        await handleTechnicalActivationFailure({
          stage: "net_preview",
          rescueReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.netUnavailableBypass,
          errorCode: netPreviewErrCode,
          errorMessage: netPreviewErrMsg ?? "net_pence_unavailable",
        });
        continue;
      }

      // Preferred atomic path: single Postgres RPC locks trips CAS FIRST,
      // stamps ONE authoritative clock_timestamp() for created_at / offered_at /
      // expires_at / offer_snapshot / trips arm state, and inserts ride_offers
      // inside the same transaction (zero Realtime/push/expiry-sweep race,
      // zero clock-skew dependence, zero phantom offers on CAS failure).
      const preInsertNowMs = Math.max(nowMs, Date.now());
      const initialDeadlineMs = departureAck
        ? computeDepartureAckDeadlineMs({
          nowMs: preInsertNowMs,
          countdownSeconds,
        })
        : preInsertNowMs + countdownSeconds * 1000;
      const initialExpiresAt = new Date(initialDeadlineMs).toISOString();

      const initialSnapshot = buildExclusiveActivationOfferSnapshot({
        trip: trip as any,
        confirmedDriverId,
        netPence,
        kind: decision.kind,
        expiresAtIso: initialExpiresAt,
        departureAcknowledgement: departureAck,
        ackNonce: departureAck ? ackNonce : null,
      });

      let offerId = "";
      let expiresAt = initialExpiresAt;
      let usedAtomicRpc = false;

      let atomicResult: unknown = null;
      let atomicErr: { code?: string; message?: string } | null = null;
      try {
        const rpcRes = await supabase.rpc(
          "arm_scheduled_exclusive_activation",
          {
            p_trip_id: trip.id,
            p_driver_id: confirmedDriverId,
            p_countdown_seconds: countdownSeconds,
            p_offered_driver_net_pence: netPence,
            p_is_stacked: eligibility.isStacked,
            p_offer_snapshot: initialSnapshot,
            p_departure_ack: departureAck,
            p_ack_nonce: departureAck ? ackNonce : null,
          },
        );
        atomicResult = rpcRes.data;
        atomicErr = rpcRes.error as { code?: string; message?: string } | null;
      } catch (err) {
        atomicErr = {
          code: "RPC_THROW",
          message: err instanceof Error ? err.message : String(err),
        };
      }

      const atomicErrCode = String(atomicErr?.code ?? "");
      const atomicErrMsg = String(atomicErr?.message ?? "");
      const atomicRpcMissing =
        Boolean(atomicErr) &&
        (atomicErrCode === "42883" ||
          atomicErrCode === "PGRST202" ||
          (atomicErrMsg.includes("arm_scheduled_exclusive_activation") &&
            atomicErrMsg.toLowerCase().includes("could not find")));

      if (!atomicErr && atomicResult && typeof atomicResult === "object") {
        usedAtomicRpc = true;
        const rec = atomicResult as Record<string, unknown>;
        if (rec.armed !== true || typeof rec.offer_id !== "string") {
          const casReason = typeof rec.reason === "string" ? rec.reason : "cas_not_matched";
          if (casReason === "already_armed") {
            // Idempotent recovery for duplicate/concurrent cron sweeps or lost HTTP
            // responses after Postgres commit: never create a duplicate offer, but
            // if the existing pending offer has no recorded presentation or push
            // dispatch yet, trigger idempotent push recovery once.
            const existingOfferId = typeof rec.offer_id === "string" ? rec.offer_id : null;
            let pushRecovered = false;
            if (existingOfferId) {
              try {
                const { data: existingOffer } = await supabase
                  .from("ride_offers")
                  .select("id, status, ack_at, delivered_at, delivery_trace")
                  .eq("id", existingOfferId)
                  .maybeSingle();
                const trace =
                  existingOffer?.delivery_trace &&
                    typeof existingOffer.delivery_trace === "object" &&
                    !Array.isArray(existingOffer.delivery_trace)
                    ? existingOffer.delivery_trace as Record<string, unknown>
                    : {};
                const alreadyDispatched = Boolean(
                  existingOffer?.ack_at ||
                    existingOffer?.delivered_at ||
                    trace.push_dispatched_at ||
                    trace.push_sent_at ||
                    trace.fcm_message_id,
                );
                if (existingOffer?.status === "pending" && !alreadyDispatched) {
                  await supabase.rpc("ride_offer_dispatch_push_delivery", {
                    p_offer_id: existingOfferId,
                    p_force: false,
                  });
                  pushRecovered = true;
                }
              } catch (recoverErr) {
                console.warn("SCHEDULED_JIT_ARM_ALREADY_ARMED_PUSH_RECOVER_ERR", {
                  trip_id: trip.id,
                  existing_offer_id: existingOfferId,
                  error: recoverErr instanceof Error ? recoverErr.message : String(recoverErr),
                });
              }
            }
            console.info("SCHEDULED_JIT_ARM_ALREADY_ARMED", {
              trip_id: trip.id,
              existing_offer_id: existingOfferId,
              driver_id: confirmedDriverId,
              push_recovered: pushRecovered,
              atomic_rpc: true,
            });
            continue;
          }
          console.error("SCHEDULED_JIT_ARM_CAS_FAILED", {
            trip_id: trip.id,
            offer_id: null,
            driver_id: confirmedDriverId,
            arm_error: casReason,
            armed_rows: 0,
            scheduled_status: trip.scheduled_status,
            trip_status: trip.status,
            atomic_rpc: true,
          });
          await upsertScheduledJitOpsAlert(supabase, {
            fingerprint: `scheduled_jit_arm_cas_failed:${trip.id}`,
            title: "Scheduled JIT arm CAS failed (atomic — zero phantom offer)",
            related_trip_id: trip.id,
            severity: "critical",
            description:
              "Atomic JIT arm CAS matched zero rows before offer insert. Next cron retries.",
            metadata: {
              confirmed_driver_id: confirmedDriverId,
              arm_error: casReason,
              scheduled_status: trip.scheduled_status,
              trip_status: trip.status,
              decision_action: decision.action,
              deadline_iso: new Date(decision.deadlineMs).toISOString(),
            },
          });
          continue;
        }
        offerId = rec.offer_id;
        expiresAt = typeof rec.expires_at === "string" ? rec.expires_at : initialExpiresAt;
      } else if (!atomicRpcMissing && atomicErr) {
        // Recoverable DB/RPC/network/schema failure — NEVER immediately strip
        // confirmed_driver_id or rebroadcast. Retain assignment for automatic retry
        // within the bounded operational window; only rescue (non-driver fault) if exhausted.
        await handleTechnicalActivationFailure({
          stage: "atomic_rpc",
          rescueReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.insertBlockedBypass,
          errorCode: atomicErrCode || null,
          errorMessage: atomicErrMsg || "atomic_rpc_error",
        });
        continue;
      }

      if (!usedAtomicRpc) {
        // Deploy-order fallback when 20261209170000 migration is not yet applied:
        // align to Postgres created_at and fail closed if alignment UPDATE fails.
        const { data: offerRows, error: offerErr } = await supabase
          .from("ride_offers")
          .insert({
            trip_id: trip.id,
            driver_id: confirmedDriverId,
            status: "pending",
            offered_at: new Date(preInsertNowMs).toISOString(),
            expires_at: initialExpiresAt,
            offered_driver_net_pence: netPence,
            is_urgent_dispatch: false,
            is_stacked: eligibility.isStacked,
            offer_snapshot: initialSnapshot,
          })
          .select("id, created_at");

        if (offerErr || !offerRows?.length) {
          // Recoverable infrastructure insert error — retain confirmed driver within
          // bounded recovery window; only rescue as non-driver fault once exhausted.
          await handleTechnicalActivationFailure({
            stage: "fallback_offer_insert",
            rescueReason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.insertBlockedBypass,
            errorCode: String((offerErr as { code?: string })?.code ?? "") || null,
            errorMessage: String(offerErr?.message ?? "fallback_offer_insert_empty"),
          });
          continue;
        }

        offerId = String(offerRows[0].id);
        const dbCreatedAtRaw = typeof offerRows[0].created_at === "string"
          ? offerRows[0].created_at
          : null;
        const dbCreatedAtMs = dbCreatedAtRaw ? Date.parse(dbCreatedAtRaw) : NaN;
        const authoritativeNowMs = Number.isFinite(dbCreatedAtMs)
          ? dbCreatedAtMs
          : preInsertNowMs;
        const authoritativeNowIso = Number.isFinite(dbCreatedAtMs) && dbCreatedAtRaw
          ? new Date(dbCreatedAtMs).toISOString()
          : new Date(preInsertNowMs).toISOString();
        const authoritativeDeadlineMs = departureAck
          ? computeDepartureAckDeadlineMs({
            nowMs: authoritativeNowMs,
            countdownSeconds,
          })
          : authoritativeNowMs + countdownSeconds * 1000;
        expiresAt = new Date(authoritativeDeadlineMs).toISOString();

        if (Math.abs(authoritativeDeadlineMs - initialDeadlineMs) >= 50) {
          const syncedSnapshot = buildExclusiveActivationOfferSnapshot({
            trip: trip as any,
            confirmedDriverId,
            netPence,
            kind: decision.kind,
            expiresAtIso: expiresAt,
            departureAcknowledgement: departureAck,
            ackNonce: departureAck ? ackNonce : null,
          });
          const { error: alignErr } = await supabase
            .from("ride_offers")
            .update({
              offered_at: authoritativeNowIso,
              expires_at: expiresAt,
              offer_snapshot: syncedSnapshot,
            })
            .eq("id", offerId)
            .eq("status", "pending");
          if (alignErr) {
            // Keep trips.scheduled_ack_deadline_at consistent with persisted offer
            // rather than silently diverging on alignment UPDATE failure.
            console.warn("[jit-activation] fallback timestamp alignment update failed", {
              trip_id: trip.id,
              offer_id: offerId,
              error: alignErr.message,
            });
            expiresAt = initialExpiresAt;
          }
        }

        const armPatch = departureAck
          ? buildDepartureAckArmPatch({
            nowIso: authoritativeNowIso,
            deadlineIso: expiresAt,
            driverId: confirmedDriverId,
            nonce: ackNonce,
          })
          : buildExclusiveActivationArmPatch({ nowIso: authoritativeNowIso });

        const { data: armedRows, error: armErr } = await supabase
          .from("trips")
          .update(armPatch)
          .eq("id", trip.id)
          .is("completed_at", null)
          .not("status", "in", TERMINAL_TRIP_STATUS_POSTGREST_LIST)
          .in("scheduled_status", ["scheduled", "driver_assigned", "scheduled_committed"])
          .is("driver_id", null)
          .select("id");

        if (armErr || !armedRows?.length) {
          // Explicit block reason — never silent (Bug #29). Next cron retries.
          console.error("SCHEDULED_JIT_ARM_CAS_FAILED", {
            trip_id: trip.id,
            offer_id: offerId,
            driver_id: confirmedDriverId,
            arm_error: armErr?.message ?? null,
            armed_rows: armedRows?.length ?? 0,
            scheduled_status: trip.scheduled_status,
            trip_status: trip.status,
          });
          await upsertScheduledJitOpsAlert(supabase, {
            fingerprint: `scheduled_jit_arm_cas_failed:${trip.id}`,
            title: "Scheduled JIT arm CAS failed — offer cancelled",
            related_trip_id: trip.id,
            severity: "critical",
            description:
              "JIT arm CAS matched zero rows; exclusive offer cancelled. Next cron retries.",
            metadata: {
              offer_id: offerId,
              confirmed_driver_id: confirmedDriverId,
              arm_error: armErr?.message ?? "zero_rows",
              scheduled_status: trip.scheduled_status,
              trip_status: trip.status,
              decision_action: decision.action,
              deadline_iso: new Date(decision.deadlineMs).toISOString(),
            },
          });
          await supabase
            .from("ride_offers")
            .update({ status: "cancelled", updated_at: now.toISOString() })
            .eq("id", offerId);
          continue;
        }
      }

      const logAction = departureAck
        ? "scheduled_jit_arm_departure_ack"
        : "scheduled_jit_arm_exclusive_nro";
      await input.logSnapshot({
        tripId: trip.id,
        action: logAction,
        stage: "offer_inserted",
        driverId: confirmedDriverId,
        metadata: {
          source: decision.source,
          kind: decision.kind,
          deadline_at: new Date(decision.deadlineMs).toISOString(),
          eta_source: etaSource,
          jit_kind: jitKind,
          execution_mode: executionMode,
          phase5_ack_deadline_at: departureAck ? expiresAt : null,
          departure_acknowledgement: departureAck,
          offer_id: offerId,
          ack_nonce: departureAck ? ackNonce : null,
          // Same device_id authoritative push will target.
          active_device_id: capabilitySnapshot?.deviceId ?? null,
          client_capabilities: capabilitySnapshot?.capabilities ?? [],
        },
      });
      console.log(
        departureAck ? "SCHEDULED_JIT_ARM_DEPARTURE_ACK" : "SCHEDULED_JIT_ARM_EXCLUSIVE_NRO",
        {
          trip_id: trip.id,
          offer_id: offerId,
          driver_id: confirmedDriverId,
          source: decision.source,
          ack_deadline_at: departureAck ? expiresAt : null,
          active_device_id: capabilitySnapshot?.deviceId ?? null,
        },
      );
      armed++;
      continue;
    }

    // activate_now must never run — en_route only after Heading to Pickup.
    console.warn("[jit-activation] unexpected decision ignored (Phase 5 fail-closed)", {
      trip_id: trip.id,
      action: (decision as { action?: string }).action,
    });
    } catch (tripErr) {
      // One trip must never abort the whole confirmed-JIT sweep (Bug #29).
      console.error("[jit-activation] per-trip failure isolated", {
        trip_id: trip?.id ?? null,
        error: tripErr instanceof Error ? tripErr.message : String(tripErr),
      });
      await upsertScheduledJitOpsAlert(supabase, {
        fingerprint: `scheduled_jit_trip_eval_failed:${String(trip?.id ?? "unknown")}`,
        title: "Scheduled JIT trip evaluation failed",
        related_trip_id: trip?.id ? String(trip.id) : null,
        severity: "critical",
        description:
          "Per-trip JIT evaluation threw; sweep continued for other confirmed bookings.",
        metadata: {
          error: tripErr instanceof Error ? tripErr.message : String(tripErr),
          confirmed_driver_id: trip?.confirmed_driver_id ?? null,
        },
      });
    }
  }

  return { activated, armed, monitored, rescued };
}

export function resolveJitConfigFromSettingsRow(
  row: Record<string, unknown> | null | undefined,
): ScheduledJitActivationConfig {
  return resolveScheduledJitActivationConfig(row as any);
}

async function loadDriverClientCapabilitySnapshot(
  supabase: AnySupabaseClient,
  driverId: string,
): Promise<DriverClientCapabilitySnapshot | null> {
  try {
    // Sole active device only — same row authoritative push resolves.
    const { data } = await supabase
      .from("driver_active_devices")
      .select("device_id, client_capabilities, app_version")
      .eq("driver_id", driverId)
      .maybeSingle();
    if (!data) return null;
    const deviceId =
      typeof (data as { device_id?: unknown }).device_id === "string"
        ? String((data as { device_id: string }).device_id).trim()
        : "";
    return {
      deviceId: deviceId || null,
      capabilities: normalizeCapabilityList(
        (data as { client_capabilities?: unknown }).client_capabilities,
      ),
      appVersion:
        typeof (data as { app_version?: unknown }).app_version === "string"
          ? String((data as { app_version: string }).app_version)
          : null,
    };
  } catch {
    return null;
  }
}
