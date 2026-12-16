import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { serveWithEdgeTiming, type EdgeStageClock } from "../_shared/edgeFunctionTiming.ts";
import {
  corsHeaders,
  checkRateLimit,
  getClientIP,
  rateLimitResponse,
  successResponse,
  errorResponse,
  logAuditEvent,
} from "../_shared/security.ts";
import { requireUser } from "../_shared/internalAuth.ts";
import { disposeTerminalTripPayment } from "../_shared/terminalTripPaymentDisposition.ts";
import {
  hasActiveDriverAssignment,
  resolveTerminalPaymentDecision,
  type FarePricingFeeConfig,
  type TerminalPaymentDecision,
} from "../_shared/terminalFeeDecisionSSOT.ts";
import {
  finalizeWaitingSegmentsAtTerminal,
  noShowEligibleFromCountedSeconds,
  resolveCanonicalWaitingSeconds,
  WAITING_EVIDENCE_UNAVAILABLE,
} from "../_shared/waitingSegmentClock.ts";
import {
  persistCustomerTripCancelledForAsyncDeliver,
  type CustomerTripCancelNotifyActor,
} from "../_shared/customerLifecycleNotifyDurable.ts";
import { notifyDriverTripStopped } from "../_shared/notifyDriverTripStopped.ts";
import {
  isDriverEligibleForCancelTripNotify,
  resolveCancelNotifyAssignedDriverId,
} from "../_shared/driverCancelNotifyRecipientSSOT.ts";
import { maybeResumeTerminalFeeSettlementAfterProviderFee } from "../_shared/terminalFeeSettlementResumptionSSOT.ts";
import { shouldSettleCancelledWithFeeAsTerminalTen } from "../_shared/terminalFeePolicySSOT.ts";
import { buildCancelledScheduledStatePatch } from "../_shared/tripTerminalDispatch.ts";
import { broadcastScheduledMarketplaceChanged } from "../_shared/scheduledMarketplaceRealtimeBroadcastSSOT.ts";
import { scheduleEdgeBackground } from "../_shared/scheduleEdgeBackground.ts";
// #60B / MK-261120-004: STATIC import — dynamic import of this SSOT crashed
// production cancel-trip (ERR_MODULE_NOT_FOUND → HTTP 500 ×4) when the module
// was missing from the Edge bundle. Static import fails deploy if absent.
import { resolveCancelTripCallerAuthority } from "./lib/cancelTripCallerAuthSSOT.ts";


/**
 * cancel-trip
 *
 * Handles cancellation logic for both riders and drivers.
 * Implements the two-phase grace period:
 *   A) Post-booking (after driver assigned, before arrival)
 *   B) Post-arrival (after driver taps arrived)
 *
 * Uses existing fare_pricing_settings fields:
 *   - cancellation_grace_period_minutes
 *   - cancellation_fee_pence
 *   - cancellation_apply_after_arrival_only
 *   - no_show_fee_pence
 *   - no_show_wait_time_minutes
 *   - no_show_apply_after_arrival_only
 *
 * Auth: verify_jwt may be false at the gateway; requireUser() still rejects
 * missing/invalid Bearer JWTs before #57 authority runs. Guest cancel mints a
 * passenger JWT via guest-trip-action — never trusts body cancelled_by alone.
 */

const RATE_LIMIT_CONFIG = { limit: 30, windowMs: 60 * 1000 };

const CANCEL_ASSIGNMENT_CAS_ATTEMPTS = 3;

function mapTerminalDecisionToCancelFields(
  decision: TerminalPaymentDecision,
  reason: string | undefined,
): {
  appliedFee: number;
  feeType: string;
  financialOutcome: string;
  cancellationReasonFinal: string;
} {
  switch (decision.disposition_reason) {
    case "LATE_PASSENGER_CANCELLATION":
      return {
        appliedFee: decision.fee_amount_pence,
        feeType: "late_cancellation",
        financialOutcome: "LATE_PASSENGER_CANCELLATION",
        cancellationReasonFinal: reason || "late_passenger_cancellation",
      };
    case "ARRIVAL_CANCELLATION_FEE":
      return {
        appliedFee: decision.fee_amount_pence,
        feeType: "arrival_cancellation",
        financialOutcome: "ARRIVAL_CANCELLATION",
        cancellationReasonFinal: reason || "arrival_cancellation_fee",
      };
    case "OTHER_CANCELLATION_FEE":
      return {
        appliedFee: decision.fee_amount_pence,
        feeType: "cancellation",
        financialOutcome: "CANCELLED_WITH_FEE",
        cancellationReasonFinal: reason || "cancelled_after_grace",
      };
    case "CUSTOMER_NO_SHOW":
      return {
        appliedFee: decision.fee_amount_pence,
        feeType: "no_show",
        financialOutcome: "NO_SHOW",
        cancellationReasonFinal: reason || "no_show",
      };
    default:
      return {
        appliedFee: 0,
        feeType: "none",
        financialOutcome: "CANCELLED_NO_FEE",
        cancellationReasonFinal: reason || decision.terminal_reason || "cancelled",
      };
  }
}

serveWithEdgeTiming("cancel-trip", corsHeaders, async (req, stages?: EdgeStageClock) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const clientIP = getClientIP(req);
  const userAgent = req.headers.get("user-agent") || "unknown";

  const rl = checkRateLimit(clientIP, RATE_LIMIT_CONFIG);
  try {
    // Require an authenticated caller (rider, driver, or admin)
    const authed = await requireUser(req);
    stages?.mark("auth_end");
    if (authed instanceof Response) return authed;
    const callerUserId = authed.userId;

    let body: {
      trip_id: string;
      cancelled_by: string; // 'rider' | 'driver' | 'admin'
      cancelled_by_id?: string;
      reason?: string;
      is_no_show?: boolean;
    };

    try {
      body = await req.json();
    } catch {
      return errorResponse("Invalid JSON", 400);
    }

    const { trip_id, reason, is_no_show } = body;
    const claimedCancelledBy = body.cancelled_by;

    if (!trip_id || !claimedCancelledBy) {
      return errorResponse("Missing trip_id or cancelled_by", 400);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseKey);

    // Parallelise independent read-only trip + caller identity lookups
    // (saves 3 serial Postgres RTTs on every cancellation while preserving
    // identical #57 authority semantics and error precedence).
    stages?.mark("preflight_reads_start");
    const [tripRes, adminRoleRes, customerRes, driverRes] = await Promise.all([
      supabase
        .from("trips")
        .select(
          "id, status, dispatch_status, driver_id, confirmed_driver_id, previous_driver_id, cancelled_driver_ids, excluded_driver_ids, passenger_id, corporate_account_id, service_area_id, vehicle_type_id, assigned_at, arrived_at, cancellation_grace_expires_at, free_wait_expires_at, payment_method, waiting_minutes, waiting_charge_pence, scheduled_at, started_at, is_scheduled, scheduled_status, completed_at, authorised_amount_pence, payment_session_id, payment_provider",
        )
        .eq("id", trip_id)
        .maybeSingle(),
      supabase
        .from("user_roles")
        .select("role")
        .eq("user_id", callerUserId)
        .in("role", ["admin", "super_admin"])
        .maybeSingle(),
      // Dual-role accounts (Customer + Driver) are valid. Prefer passenger
      // ownership for claimed rider cancels; never use .single() which 406s on
      // duplicates and would false-deny #57 rider authority.
      supabase
        .from("customers")
        .select("id")
        .eq("user_id", callerUserId)
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle(),
      supabase
        .from("drivers")
        .select("id")
        .eq("user_id", callerUserId)
        .order("created_at", { ascending: true })
        .limit(1)
        .maybeSingle(),
    ]);
    stages?.mark("preflight_reads_end");

    const { data: trip, error: tripErr } = tripRes;
    if (tripErr) {
      console.error("[cancel-trip] trip lookup failed", tripErr);
      return errorResponse(`Trip lookup failed: ${tripErr.message}`, 500);
    }
    if (!trip) {
      return errorResponse("Trip not found", 404);
    }

    // #57 — verify authority BEFORE any fee / mutation / payment / notify.
    // Never fall through failed rider ownership to driver assignment.
    // Never trust body cancelled_by as proof of authority.
    const adminRole = adminRoleRes.data;
    const customer = customerRes.data;
    const driver = driverRes.data;

    // Fast-path: if direct passenger or assigned-driver ownership already
    // satisfies claimedCancelledBy, skip staff/corporate admin page-gate queries
    // (saves another 1-2 serial DB queries on normal rider/driver cancels).
    const directPassengerMatch =
      claimedCancelledBy === "rider"
      && Boolean(customer?.id && trip.passenger_id && customer.id === trip.passenger_id);
    const directDriverMatch =
      claimedCancelledBy === "driver"
      && Boolean(
        driver?.id
        && (driver.id === trip.driver_id || driver.id === trip.confirmed_driver_id),
      );

    // #110 P6 H1 — corporate / staff trip managers (server-verified, never body role).
    let isCorporateMemberOfTrip = false;
    const corporateAccountId = typeof trip.corporate_account_id === "string"
      ? trip.corporate_account_id
      : null;
    if (corporateAccountId && !directPassengerMatch && !directDriverMatch) {
      const [{ data: cu }, { data: cua }] = await Promise.all([
        supabase.from("corporate_users").select("id")
          .eq("user_id", callerUserId).eq("corporate_account_id", corporateAccountId).limit(1),
        supabase.from("corporate_user_accounts").select("id")
          .eq("user_id", callerUserId).eq("corporate_account_id", corporateAccountId).limit(1),
      ]);
      isCorporateMemberOfTrip = (cu?.length ?? 0) > 0 || (cua?.length ?? 0) > 0;
    }
    let isStaffTripManager = false;
    if (!adminRole && !directPassengerMatch && !directDriverMatch) {
      try {
        const { requireAnyPageAccess } = await import("../_shared/adminPaymentGate.ts");
        const staffGate = await requireAnyPageAccess(
          { ok: true, supabase, userId: callerUserId },
          ["active-trips", "corporate-accounts"],
        );
        isStaffTripManager = staffGate.ok === true;
      } catch {
        isStaffTripManager = false;
      }
    }
    stages?.mark("authz_end");

    const authz = resolveCancelTripCallerAuthority({
      claimedCancelledBy,
      isAdmin: Boolean(adminRole),
      isStaffTripManager,
      isCorporateMemberOfTrip,
      callerUserId,
      customerId: customer?.id ?? null,
      driverId: driver?.id ?? null,
      tripPassengerId: trip.passenger_id ?? null,
      tripDriverId: trip.driver_id ?? null,
      tripConfirmedDriverId: trip.confirmed_driver_id ?? null,
    });
    if (!authz.ok) {
      return errorResponse(authz.error, authz.status);
    }
    const cancelled_by_id = authz.cancelledById;
    // Authoritative workflow role — never the raw body after this point.
    const cancelled_by = authz.cancelledBy;

    const terminalStatuses = ["completed", "cancelled", "no_show"];
    if (terminalStatuses.includes(trip.status)) {
      return errorResponse(`Trip already in terminal status: ${trip.status}`, 400);
    }
    // The journey ended; status may still be settling payment. Cancelling now would
    // strand the captured fare and the posted driver earning (MK-260923-017).
    if (trip.completed_at) {
      return errorResponse("Trip journey already completed — it cannot be cancelled", 409);
    }

    // Fetch fare pricing settings — Admin Panel is the single source of truth.
    // No fallback defaults: if config is missing, reject the request.
    if (!trip.service_area_id) {
      return errorResponse("Trip has no service_area_id — cannot resolve lifecycle rules", 400);
    }

    const fpsQuery = supabase
      .from("fare_pricing_settings")
      .select(
        "id, cancellation_fee_pence, cancellation_grace_period_minutes, cancellation_apply_after_arrival_only, no_show_fee_pence, no_show_wait_time_minutes, no_show_apply_after_arrival_only, waiting_per_minute_pence, late_cancel_enabled, late_cancel_threshold_minutes, late_cancel_fee_pence, arrival_cancellation_enabled, arrival_cancellation_fee_pence, arrival_cancellation_apply_after_free_waiting_expired, arrival_cancellation_after_arrival_only, free_waiting_minutes"
      )
      .eq("service_area_id", trip.service_area_id);

    if (trip.vehicle_type_id) {
      fpsQuery.eq("vehicle_type_id", trip.vehicle_type_id);
    }

    const { data: fps, error: fpsErr } = await fpsQuery.maybeSingle();

    if (fpsErr || !fps) {
      console.error(
        `[cancel-trip] No fare_pricing_settings found for service_area=${trip.service_area_id}, vehicle_type=${trip.vehicle_type_id}. Admin must configure lifecycle rules first.`
      );
      return errorResponse(
        "No fare pricing settings configured for this service area. Please configure lifecycle rules in Admin Panel.",
        422
      );
    }

    const noShowFeePence = fps.no_show_fee_pence;
    const noShowWaitTimeMinutes = fps.no_show_wait_time_minutes;
    const noShowApplyAfterArrivalOnly = fps.no_show_apply_after_arrival_only;
    const lateCancelEnabled = fps.late_cancel_enabled;
    const lateCancelThresholdMinutes = fps.late_cancel_threshold_minutes;
    const lateCancelFeePence = fps.late_cancel_fee_pence;

    const now = new Date();
    const decisionAtIso = now.toISOString();
    let appliedFee = 0;
    let feeType = "none";
    let cancellationReasonFinal = reason || "cancelled";
    let financialOutcome = "CANCELLED_NO_FEE";
    let tripStatus = "cancelled";

    // Counted waiting is resolved from trip_waiting_segments at the decision
    // time. The trips counter is a cache and never decides a fee. When the
    // segments cannot be read the request fails before any trip or payment
    // mutation: no NO_FEE decision, no release, hold kept, caller retries.
    let canonicalPickupWaitingSeconds: number | null = null;
    const resolvePickupWaitingAtDecision = async (): Promise<number | null> => {
      const resolved = await resolveCanonicalWaitingSeconds(supabase, {
        tripId: trip_id,
        locationType: "pickup",
        atIso: decisionAtIso,
      });
      if (!resolved.ok) {
        console.error("[cancel-trip] WAITING_EVIDENCE_UNAVAILABLE — no decision, no mutation", {
          trip_id,
          reason: resolved.reason,
          message: resolved.message,
          evaluated_at: decisionAtIso,
        });
        return null;
      }
      canonicalPickupWaitingSeconds = resolved.countedSeconds;
      return resolved.countedSeconds;
    };
    const waitingEvidenceUnavailableResponse = () =>
      errorResponse(
        WAITING_EVIDENCE_UNAVAILABLE,
        "Unable to verify waiting time right now. Please try again.",
        503,
      );

    // ══════════════════════════════════════════
    // NO-SHOW PATH (driver-initiated)
    // ══════════════════════════════════════════
    if (is_no_show && cancelled_by === "driver") {
      if (noShowApplyAfterArrivalOnly && !trip.arrived_at) {
        return errorResponse("No-show can only be triggered after driver arrival", 400);
      }

      // Counted in-radius seconds only. Wall-clock since arrival advances
      // while the driver is outside the pickup radius and must not qualify.
      const countedNoShowSeconds = await resolvePickupWaitingAtDecision();
      if (countedNoShowSeconds == null) return waitingEvidenceUnavailableResponse();
      if (!noShowEligibleFromCountedSeconds({
        countedSeconds: countedNoShowSeconds,
        requiredWaitMinutes: Number(noShowWaitTimeMinutes ?? 0),
      })) {
        return errorResponse(
          `Must wait ${noShowWaitTimeMinutes} in-radius minutes before no-show. Counted: ${Math.floor(countedNoShowSeconds)}s`,
          400
        );
      }

      appliedFee = noShowFeePence;
      feeType = "no_show";
      cancellationReasonFinal = "no_show";
      financialOutcome = "NO_SHOW";
      tripStatus = "no_show";

      // Calculate any accumulated waiting charge
      const waitingCharge = trip.waiting_charge_pence || 0;

      console.log(
        `[cancel-trip] NO_SHOW trip ${trip_id}: fee=${appliedFee}p, waiting=${waitingCharge}p`
      );
    }
    // ══════════════════════════════════════════
    // CANCELLATION PATH (rider or admin)
    // Fee decision owner: terminalFeeDecisionSSOT (same as dispose).
    // Late cancel requires an active assignment at commit — searching/rematching
    // with no live driver is free even inside the scheduled window (MK-261104-003).
    // ══════════════════════════════════════════
    else if (cancelled_by === "rider" || cancelled_by === "admin") {
      if (
        fps.arrival_cancellation_enabled === true &&
        trip.arrived_at &&
        (cancelled_by === "rider" || cancelled_by === "admin")
      ) {
        const counted = await resolvePickupWaitingAtDecision();
        if (counted == null) return waitingEvidenceUnavailableResponse();
      }

      const feeConfig: FarePricingFeeConfig = {
        cancellation_fee_pence: fps.cancellation_fee_pence,
        cancellation_grace_period_minutes: fps.cancellation_grace_period_minutes,
        cancellation_apply_after_arrival_only: fps.cancellation_apply_after_arrival_only,
        no_show_fee_pence: fps.no_show_fee_pence,
        no_show_wait_time_minutes: fps.no_show_wait_time_minutes,
        no_show_apply_after_arrival_only: fps.no_show_apply_after_arrival_only,
        late_cancel_enabled: fps.late_cancel_enabled,
        late_cancel_threshold_minutes: fps.late_cancel_threshold_minutes,
        late_cancel_fee_pence: fps.late_cancel_fee_pence,
        arrival_cancellation_enabled: fps.arrival_cancellation_enabled,
        arrival_cancellation_fee_pence: fps.arrival_cancellation_fee_pence,
        arrival_cancellation_apply_after_free_waiting_expired:
          fps.arrival_cancellation_apply_after_free_waiting_expired,
        arrival_cancellation_after_arrival_only: fps.arrival_cancellation_after_arrival_only,
        free_waiting_minutes: fps.free_waiting_minutes,
      };

      // Admin cancel-trip still evaluates customer fee policy the same way as rider
      // (legacy cancel-trip behaviour). Admin panel full-release uses admin-trip-actions.
      const decisionCancelledBy = cancelled_by === "admin" ? "rider" : cancelled_by;
      const terminalDecision = resolveTerminalPaymentDecision({
        evidence: {
          trip_id,
          trip_status: "cancelled",
          started_at: trip.started_at ?? null,
          arrived_at: trip.arrived_at ?? null,
          free_wait_expires_at: trip.free_wait_expires_at ?? null,
          cancelled_at: decisionAtIso,
          cancelled_by: decisionCancelledBy,
          scheduled_at: trip.scheduled_at ?? null,
          cancellation_grace_expires_at: trip.cancellation_grace_expires_at ?? null,
          driver_id: trip.driver_id ?? null,
          confirmed_driver_id: trip.confirmed_driver_id ?? null,
          no_show_recorded: false,
          authorised_amount_pence: Math.max(0, Math.round(Number(trip.authorised_amount_pence ?? 0))),
          previously_captured_amount_pence: 0,
          payment_session_id: trip.payment_session_id ?? null,
          provider: trip.payment_provider ?? "revolut",
          decision_at: decisionAtIso,
          pickup_waiting_counted_seconds: canonicalPickupWaitingSeconds,
        },
        config: feeConfig,
        feePolicyId: fps.id ?? null,
      });

      const mapped = mapTerminalDecisionToCancelFields(terminalDecision, reason);
      appliedFee = mapped.appliedFee;
      feeType = mapped.feeType;
      financialOutcome = mapped.financialOutcome;
      cancellationReasonFinal = mapped.cancellationReasonFinal;

      console.log(
        `[cancel-trip] SSOT fee decision: trip=${trip_id}, reason=${terminalDecision.disposition_reason}, ` +
          `fee=${appliedFee}p, active_assignment=${hasActiveDriverAssignment(trip)}, ` +
          `driver_id=${trip.driver_id ?? "null"}, confirmed_driver_id=${trip.confirmed_driver_id ?? "null"}`,
      );
    }
    // Driver cancellation (not no-show)
    else if (cancelled_by === "driver") {
      appliedFee = 0;
      feeType = "none";
      cancellationReasonFinal = reason || "driver_cancelled";
      financialOutcome = "CANCELLED_NO_FEE";
    }

    // ══════════════════════════════════════════
    // UPDATE TRIP (assignment compare-and-set)
    // ══════════════════════════════════════════
    // Commit only if live assignment still matches the fee decision snapshot.
    // Replacement accept uses accept_ride_offer FOR UPDATE and rejects cancelled
    // trips; if accept wins first we retry with the new assignment. If cancel
    // wins first, outstanding offers are revoked below and late accept fails.
    let entitledDriverId: string | null = trip.confirmed_driver_id ?? trip.driver_id ?? null;
    let cancelCommitted = false;
    let lastUpdateErr: { message?: string } | null = null;

    for (let attempt = 1; attempt <= CANCEL_ASSIGNMENT_CAS_ATTEMPTS; attempt++) {
      if (attempt > 1 && (cancelled_by === "rider" || cancelled_by === "admin") && !is_no_show) {
        const { data: freshTrip, error: freshErr } = await supabase
          .from("trips")
          .select(
            "id, status, dispatch_status, driver_id, confirmed_driver_id, previous_driver_id, cancelled_driver_ids, excluded_driver_ids, passenger_id, service_area_id, vehicle_type_id, assigned_at, arrived_at, cancellation_grace_expires_at, free_wait_expires_at, payment_method, waiting_minutes, waiting_charge_pence, scheduled_at, started_at, is_scheduled, scheduled_status, completed_at, authorised_amount_pence, payment_session_id, payment_provider",
          )
          .eq("id", trip_id)
          .maybeSingle();
        if (freshErr || !freshTrip) {
          console.error("[cancel-trip] CAS refetch failed", freshErr);
          return errorResponse("Failed to cancel trip", 500);
        }
        if (terminalStatuses.includes(freshTrip.status) || freshTrip.completed_at) {
          return errorResponse(
            "Trip completed or reached a terminal status before it could be cancelled",
            409,
          );
        }
        Object.assign(trip, freshTrip);
        entitledDriverId = trip.confirmed_driver_id ?? trip.driver_id ?? null;

        const feeConfig: FarePricingFeeConfig = {
          cancellation_fee_pence: fps.cancellation_fee_pence,
          cancellation_grace_period_minutes: fps.cancellation_grace_period_minutes,
          cancellation_apply_after_arrival_only: fps.cancellation_apply_after_arrival_only,
          no_show_fee_pence: fps.no_show_fee_pence,
          no_show_wait_time_minutes: fps.no_show_wait_time_minutes,
          no_show_apply_after_arrival_only: fps.no_show_apply_after_arrival_only,
          late_cancel_enabled: fps.late_cancel_enabled,
          late_cancel_threshold_minutes: fps.late_cancel_threshold_minutes,
          late_cancel_fee_pence: fps.late_cancel_fee_pence,
          arrival_cancellation_enabled: fps.arrival_cancellation_enabled,
          arrival_cancellation_fee_pence: fps.arrival_cancellation_fee_pence,
          arrival_cancellation_apply_after_free_waiting_expired:
            fps.arrival_cancellation_apply_after_free_waiting_expired,
          arrival_cancellation_after_arrival_only: fps.arrival_cancellation_after_arrival_only,
          free_waiting_minutes: fps.free_waiting_minutes,
        };
        if (fps.arrival_cancellation_enabled === true && trip.arrived_at) {
          const counted = await resolvePickupWaitingAtDecision();
          if (counted == null) return waitingEvidenceUnavailableResponse();
        }
        const decisionCancelledBy = cancelled_by === "admin" ? "rider" : cancelled_by;
        const terminalDecision = resolveTerminalPaymentDecision({
          evidence: {
            trip_id,
            trip_status: "cancelled",
            started_at: trip.started_at ?? null,
            arrived_at: trip.arrived_at ?? null,
            free_wait_expires_at: trip.free_wait_expires_at ?? null,
            cancelled_at: decisionAtIso,
            cancelled_by: decisionCancelledBy,
            scheduled_at: trip.scheduled_at ?? null,
            cancellation_grace_expires_at: trip.cancellation_grace_expires_at ?? null,
            driver_id: trip.driver_id ?? null,
            confirmed_driver_id: trip.confirmed_driver_id ?? null,
            no_show_recorded: false,
            authorised_amount_pence: Math.max(0, Math.round(Number(trip.authorised_amount_pence ?? 0))),
            previously_captured_amount_pence: 0,
            payment_session_id: trip.payment_session_id ?? null,
            provider: trip.payment_provider ?? "revolut",
            decision_at: decisionAtIso,
            pickup_waiting_counted_seconds: canonicalPickupWaitingSeconds,
          },
          config: feeConfig,
          feePolicyId: fps.id ?? null,
        });
        const mapped = mapTerminalDecisionToCancelFields(terminalDecision, reason);
        appliedFee = mapped.appliedFee;
        feeType = mapped.feeType;
        financialOutcome = mapped.financialOutcome;
        cancellationReasonFinal = mapped.cancellationReasonFinal;
        console.log(
          `[cancel-trip] SSOT fee re-decision after assignment race: attempt=${attempt}, ` +
            `reason=${terminalDecision.disposition_reason}, fee=${appliedFee}p, ` +
            `active_assignment=${hasActiveDriverAssignment(trip)}`,
        );
      }

      // Active assignment is cleared by enforce_trip_cancel_assignment_invariant.
      // previous_driver_id keeps the driver who accepted/arrived so settlement
      // and driver history do not depend on the nulled driver_id.
      const tripUpdate: Record<string, unknown> = {
        status: tripStatus,
        cancelled_at: decisionAtIso,
        cancelled_by: cancelled_by,
        cancellation_reason: cancellationReasonFinal,
        cancellation_fee_pence: appliedFee,
        financial_outcome: financialOutcome,
        negotiation_owner_driver_id: null,
        current_offer_driver_id: null,
        negotiation_locked_until: null,
        current_offer_expires_at: null,
        searching_expires_at: null,
        dispatch_status: "cancelled",
        updated_at: now.toISOString(),
      };
      if (appliedFee <= 0) {
        tripUpdate.late_cancel_fee_pence = 0;
      } else if (feeType === "late_cancellation") {
        tripUpdate.late_cancel_fee_pence = appliedFee;
      }
      if (feeType === "no_show") {
        tripUpdate.no_show_charge_pence = appliedFee;
      }
      // #111B — zero-commission terminal fees must not inherit trip commission stamps.
      if (
        feeType === "no_show"
        || feeType === "arrival_cancellation"
        || feeType === "late_cancellation"
        || (feeType === "cancellation" && shouldSettleCancelledWithFeeAsTerminalTen())
      ) {
        tripUpdate.commission_pence = 0;
        tripUpdate.commission_pct = 0;
        tripUpdate.accepted_commission_percent = 0;
        tripUpdate.driver_tier_commission_percent = 0;
      }
      entitledDriverId = trip.confirmed_driver_id ?? trip.driver_id ?? null;
      if (entitledDriverId) {
        tripUpdate.previous_driver_id = entitledDriverId;
      }

      // schedule-dispatch selects by scheduled_status; a cancelled scheduled trip
      // must not stay eligible for urgent conversion (MK-260916-030).
      Object.assign(tripUpdate, buildCancelledScheduledStatePatch(trip));

      const snapDriverId = trip.driver_id ?? null;
      const snapConfirmedId = trip.confirmed_driver_id ?? null;
      let updateQuery = supabase
        .from("trips")
        .update(tripUpdate)
        .eq("id", trip_id)
        .is("completed_at", null)
        .not("status", "in", `(${terminalStatuses.join(",")})`);
      updateQuery = snapDriverId == null
        ? updateQuery.is("driver_id", null)
        : updateQuery.eq("driver_id", snapDriverId);
      updateQuery = snapConfirmedId == null
        ? updateQuery.is("confirmed_driver_id", null)
        : updateQuery.eq("confirmed_driver_id", snapConfirmedId);

      const { data: cancelledRows, error: updateErr } = await updateQuery.select("id");
      if (updateErr) {
        lastUpdateErr = updateErr;
        console.error("[cancel-trip] update error:", updateErr);
        return errorResponse("Failed to cancel trip", 500);
      }
      if (cancelledRows && cancelledRows.length > 0) {
        cancelCommitted = true;
        break;
      }
      console.warn(
        `[cancel-trip] assignment CAS miss attempt=${attempt}/${CANCEL_ASSIGNMENT_CAS_ATTEMPTS} trip=${trip_id}`,
      );
    }

    if (!cancelCommitted) {
      if (lastUpdateErr) {
        return errorResponse("Failed to cancel trip", 500);
      }
      return errorResponse(
        "Trip assignment changed or reached a terminal status before it could be cancelled",
        409,
      );
    }

    // Scheduled marketplace: invalidate Driver Requested lists (no passenger PII).
    if (trip.is_scheduled || trip.scheduled_at) {
      try {
        await broadcastScheduledMarketplaceChanged(supabase, {
          tripId: trip_id,
          serviceAreaId: trip.service_area_id ?? null,
          reason: "cancelled",
        });
      } catch (broadcastErr) {
        console.warn("[cancel-trip] scheduled marketplace broadcast non-fatal", broadcastErr);
      }
    }

    // Close the open pickup segment at cancelled_at. The fee decision above is
    // already frozen from segments capped at decisionAtIso, so a failure here
    // cannot change it; it is logged for ops.
    if (trip.arrived_at) {
      const frozen = await finalizeWaitingSegmentsAtTerminal(supabase, {
        tripId: trip_id,
        locationType: "pickup",
        atIso: decisionAtIso,
      });
      if (!frozen.ok) {
        console.error("[cancel-trip] waiting segment finalize failed", { trip_id, ...frozen });
      } else if (
        canonicalPickupWaitingSeconds != null &&
        frozen.countedSeconds !== canonicalPickupWaitingSeconds
      ) {
        console.error("[cancel-trip] WAITING_CANONICAL_MISMATCH", {
          trip_id,
          decision_counted_seconds: canonicalPickupWaitingSeconds,
          finalized_counted_seconds: frozen.countedSeconds,
        });
      }
    }

    // Clear driver's current trip if driver was assigned
    // #66 — live assignment only (never previous_driver_id / rematch history).
    const assignedDriverId = resolveCancelNotifyAssignedDriverId(trip);
    if (assignedDriverId) {
      await supabase
        .from("drivers")
        .update({ current_trip_id: null })
        .eq("id", assignedDriverId);
    }

    // Revoke any outstanding ride offers so the driver app clears the offer card too
    const terminalNegotiation =
      cancelled_by === "driver"
        ? "cancelled_by_driver"
        : cancelled_by === "admin"
        ? "cancelled_by_admin"
        : "cancelled_by_customer";

    const { error: offersErr } = await supabase
      .from("ride_offers")
      .update({
        status: "revoked",
        revoked_reason: "trip_terminal_cancel",
        negotiation_status: terminalNegotiation,
        updated_at: now.toISOString(),
      })
      .eq("trip_id", trip_id)
      .in("status", ["pending", "countered", "accepted"]);

    if (offersErr) {
      console.error("[cancel-trip] ride_offers revoke error:", offersErr);
    }



    await supabase
      .from("customers")
      .update({ active_trip_id: null, updated_at: now.toISOString() })
      .eq("active_trip_id", trip_id);

    // Release Revolut preauth after terminal cancel is committed.
    // Fee ordering: use cancel-trip's already-computed appliedFee —
    // fee > 0 → disposer partial-captures then releases remainder;
    // fee = 0 → void full unused authorisation. Do not invent a second fee policy.
    let holdDisposition: { outcome?: string; captured_fee_pence?: number } | null = null;
    try {
      const dispositionReason =
        cancelled_by === "admin"
          ? "admin_cancel" as const
          : cancelled_by === "driver"
          ? "driver_cancel_terminal" as const
          : "customer_cancel" as const;
      holdDisposition = await disposeTerminalTripPayment(supabase, {
        tripId: trip_id,
        reason: dispositionReason,
        feePence: appliedFee,
        // Positive override of NO_FEE_FULL_RELEASE is ignored in dispose.
        // Keep the flag so admin fee=0 full-release and existing lock tests stay wired.
        forceFeePenceOverride: true,
        canonicalPickupWaitingSeconds,
      });
      console.log("[PAYMENT_AUDIT] cancel-trip hold disposition", {
        trip_id,
        fee_pence: appliedFee,
        fee_type: feeType,
        ...holdDisposition,
      });
    } catch (holdErr) {
      console.error(
        "[PAYMENT_AUDIT] cancel-trip hold disposition failed (non-fatal):",
        holdErr,
      );
    }

    const capturedFeePence = Math.max(0, Math.round(Number(holdDisposition?.captured_fee_pence ?? 0)));
    const captureConfirmed = capturedFeePence > 0 && (
      holdDisposition?.outcome === "FEE_CAPTURED_AND_REMAINDER_RELEASED" ||
      holdDisposition?.outcome === "LOCAL_RECONCILIATION_FAILED_AFTER_PROVIDER_SUCCESS"
    );
    const providerFailed = holdDisposition == null || holdDisposition.outcome === "PROVIDER_FAILED";

    // Chargeable terminal fees settle through the canonical poster after capture.
    // Driver identity is previous_driver_id, set before the assignment trigger
    // nulls driver_id. CANCELLED_WITH_FEE (#111C, owner-approved) settles via the
    // same poster (capture − ACTUAL fee, commission 0); resume enforces the
    // unified-policy cutover so earlier decisions are never settled retroactively.
    const settlesTerminalFee = feeType === "arrival_cancellation"
      || feeType === "no_show"
      || feeType === "late_cancellation"
      || (feeType === "cancellation" && shouldSettleCancelledWithFeeAsTerminalTen());

    // Provider failure must not credit a wallet. For ordinary cancels, clear the
    // fee stamp. For no-show / arrival / late terminal fees (#111A), keep stamps
    // so background retry + sweep can still capture — never erase the entitlement.
    if (appliedFee > 0 && providerFailed && !settlesTerminalFee) {
      appliedFee = 0;
      feeType = "none";
      financialOutcome = "CANCELLED_NO_FEE";
      await supabase.from("trips").update({
        cancellation_fee_pence: 0,
        financial_outcome: "CANCELLED_NO_FEE",
        arrival_cancellation_applied: false,
        updated_at: new Date().toISOString(),
      }).eq("id", trip_id);
      console.error("[cancel-trip] provider failed — fee stamp cleared, no wallet credit", { trip_id });
    } else if (appliedFee > 0 && providerFailed && settlesTerminalFee) {
      console.error("[cancel-trip] provider failed — terminal fee stamps retained for retry", {
        trip_id,
        fee_type: feeType,
        fee_pence: appliedFee,
        outcome: holdDisposition?.outcome ?? null,
      });
    }

    if (captureConfirmed && settlesTerminalFee && appliedFee > 0 && entitledDriverId) {
      try {
        await maybeResumeTerminalFeeSettlementAfterProviderFee(supabase, {
          tripId: trip_id,
          source: "cancel-trip",
        });
      } catch (finErr) {
        console.error("[cancel-trip] terminal fee settlement error:", finErr);
      }
    } else if (
      // #111 / MK-261126-001: concurrent release-terminal + cancel dispose can return
      // PROVIDER_PENDING_RECONCILIATION (claim busy / unconfirmed capture) and leave
      // AUTHORISED with fee stamps but no TEN. Retry dispose off the request path;
      // settlement resumes only after provider-confirmed fee capture.
      // #111A: also retry PROVIDER_FAILED / null disposition for terminal fees —
      // fee stamps stay; never rely on the sweep as the normal settle path.
      !captureConfirmed &&
      settlesTerminalFee &&
      appliedFee > 0 &&
      (holdDisposition?.outcome === "PROVIDER_PENDING_RECONCILIATION" ||
        holdDisposition?.outcome === "PROVIDER_FAILED" ||
        holdDisposition == null)
    ) {
      const pendingFeePence = appliedFee;
      const pendingReason =
        cancelled_by === "admin"
          ? "admin_cancel" as const
          : cancelled_by === "driver"
          ? "driver_cancel_terminal" as const
          : "customer_cancel" as const;
      const pendingWaitingSeconds = canonicalPickupWaitingSeconds;
      scheduleEdgeBackground(async () => {
        try {
          const retry = await disposeTerminalTripPayment(supabase, {
            tripId: trip_id,
            reason: pendingReason,
            feePence: pendingFeePence,
            forceFeePenceOverride: true,
            canonicalPickupWaitingSeconds: pendingWaitingSeconds,
          });
          console.log("[PAYMENT_AUDIT] cancel-trip pending disposition retry", {
            fee_pence: pendingFeePence,
            fee_type: feeType,
            ...retry,
          });
          const retryCaptured = Math.max(
            0,
            Math.round(Number(retry?.captured_fee_pence ?? 0)),
          );
          const retryConfirmed = retryCaptured > 0 && (
            retry?.outcome === "FEE_CAPTURED_AND_REMAINDER_RELEASED" ||
            retry?.outcome === "LOCAL_RECONCILIATION_FAILED_AFTER_PROVIDER_SUCCESS"
          );
          if (retryConfirmed) {
            await maybeResumeTerminalFeeSettlementAfterProviderFee(supabase, {
              tripId: trip_id,
              source: "cancel-trip_pending_retry",
            });
          }
        } catch (retryErr) {
          console.error("[cancel-trip] pending disposition retry failed", {
            trip_id,
            error: retryErr instanceof Error ? retryErr.message : String(retryErr),
          });
        }
      }, "cancel_trip_pending_disposition_retry");
    }

    await logAuditEvent(supabase, "trip_cancelled", {
      driverId: trip.driver_id || undefined,
      tripId: trip_id,
      details: {
        cancelled_by,
        cancelled_by_id,
        fee_type: feeType,
        fee_pence: appliedFee,
        reason: cancellationReasonFinal,
        financial_outcome: financialOutcome,
        was_arrived: !!trip.arrived_at,
        was_within_grace: appliedFee === 0 && feeType === "none",
        pickup_waiting_counted_seconds: canonicalPickupWaitingSeconds,
        waiting_evidence_source: canonicalPickupWaitingSeconds == null ? null : "trip_waiting_segments",
        waiting_evaluated_at: decisionAtIso,
        is_scheduled: !!trip.scheduled_at,
        late_cancel_enabled: lateCancelEnabled,
        late_cancel_threshold_minutes: lateCancelThresholdMinutes,
        late_cancel_fee_pence: lateCancelFeePence,
      },
      ipAddress: clientIP,
      userAgent,
    });

    console.log(
      `[cancel-trip] Trip ${trip_id}: status=${tripStatus}, fee=${appliedFee}p, type=${feeType}, outcome=${financialOutcome}`
    );

    {
      const by = String(cancelled_by ?? "").toLowerCase();
      const actor: CustomerTripCancelNotifyActor =
        by === "rider" || by === "customer"
          ? "customer"
          : by === "driver"
          ? "driver"
          : by === "admin"
          ? "admin"
          : by === "system" || by === "payment"
          ? by === "payment"
            ? "payment"
            : "system"
          : "system";
      const rematchSearching =
        String(tripStatus ?? "").toLowerCase() === "searching_new_driver" ||
        String(trip.dispatch_status ?? "").toLowerCase() === "searching_new_driver";
      // Persist durable intent on commit path; provider deliver stays async.
      const { intent, deliver } = await persistCustomerTripCancelledForAsyncDeliver(
        supabase,
        {
          tripId: trip_id,
          passengerId:
            typeof trip.passenger_id === "string" ? trip.passenger_id : null,
          actor,
          rematchSearching,
          source: `cancel-trip:${actor}`,
        },
      );
      if (intent.ok) {
        scheduleEdgeBackground(async () => {
          await deliver();
        }, "cancel_trip_customer_cn1_deliver");
      }
    }

    // Response messages for apps
    let riderMessage = "Trip cancelled";
    let driverMessage = "Trip has been cancelled";

    if (feeType === "none" && cancelled_by === "rider") {
      riderMessage = "Trip cancelled — no charge";
      driverMessage = "Rider cancelled within grace period — no fee";
    } else if (feeType === "cancellation") {
      riderMessage = `Trip cancelled — cancellation fee of ${appliedFee}p applied`;
      driverMessage = "Rider cancelled — cancellation fee applied";
    } else if (feeType === "no_show") {
      riderMessage = `No-show fee of ${appliedFee}p applied`;
      driverMessage = "Passenger no-show — fee applied";
    } else if (feeType === "late_cancellation") {
      riderMessage = `Trip cancelled — late cancellation fee of ${appliedFee}p applied`;
      driverMessage = "Rider cancelled late — late cancellation fee applied";
    }

    // Assigned Driver must get cancel push for BG/killed Trip Cancelled audio.
    // Skip when the Driver themselves cancelled (local UI already owns that path).
    // Searching-only / rematch-released cancels skip (#66).
    if (
      assignedDriverId &&
      cancelled_by !== "driver" &&
      isDriverEligibleForCancelTripNotify(trip, assignedDriverId)
    ) {
      void notifyDriverTripStopped(supabaseUrl, supabaseKey, assignedDriverId, {
        tripId: trip_id,
        stopReason:
          feeType === "no_show" ? "no_show" : "passenger_cancelled",
        cancelledBy: cancelled_by || "passenger",
        body: driverMessage,
      }).catch((e) =>
        console.warn("[cancel-trip] driver trip_cancelled push failed:", e)
      );
    }

    return successResponse({
      trip_id,
      status: tripStatus,
      fee_type: feeType,
      fee_pence: appliedFee,
      financial_outcome: financialOutcome,
      cancelled_by,
      reason: cancellationReasonFinal,
      rider_message: riderMessage,
      driver_message: driverMessage,
    });
  } catch (err) {
    console.error("[cancel-trip] Error:", err);
    return errorResponse(err instanceof Error ? err.message : "Unknown error", 500);
  }
});
