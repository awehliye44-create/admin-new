/**
 * scheduled-checkin
 *
 * Backend-validated check-in for confirmed scheduled rides.
 * Replaces the raw client-side Supabase update in useScheduledJobs.confirmCheckIn().
 *
 * Validates:
 *   1. Caller is the confirmed_driver_id (or current driver_id) for this trip
 *   2. Trip is not cancelled, completed, or otherwise terminal
 *   3. Trip is in a state that allows check-in
 *      (scheduled_committed, driver_assigned, or scheduled with valid scheduled_status)
 *   4. Driver is within the allowed check-in radius of the pickup location
 *   5. Trip is within the valid check-in time window
 *
 * On success:
 *   - Sets driver_id = confirmed_driver_id
 *   - Sets status = "en_route_to_pickup"
 *   - Sets scheduled_status = "driver_en_route"
 *   - Notifies customer: driver is on the way
 */

import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import {
  handleCORSPreflight,
  successResponse,
  errorResponse,
  jsonHeaders,
  securityHeaders,
  checkRateLimit,
  getClientIP,
  rateLimitResponse,
} from "../_shared/security.ts";
import { haversineKm } from "../_shared/scheduledDispatchConfig.ts";
import {
  canAcknowledgeDeparture,
  buildDepartureAckAcknowledgedFields,
  resolveDepartureAckConfig,
} from "../_shared/scheduledDepartureAckSSOT.ts";
import {
  deliverCustomerLifecycleNotify,
  persistCustomerLifecycleNotifyIntent,
} from "../_shared/customerLifecycleNotifyDurable.ts";
import { scheduleEdgeBackground } from "../_shared/scheduleEdgeBackground.ts";

const RATE_LIMIT_CONFIG = { limit: 20, windowMs: 60_000, keyPrefix: "scheduled-checkin" };

/** Maximum distance from pickup for a valid check-in (metres). */
const MAX_CHECKIN_RADIUS_METRES = 300;

/** Check-in window: how many minutes before pickup the window opens. */
const CHECKIN_WINDOW_OPENS_MINUTES_BEFORE_PICKUP = 20;

/** How many minutes past pickup the window stays open (grace for late arrivals). */
const CHECKIN_WINDOW_GRACE_AFTER_PICKUP_MINUTES = 15;

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return handleCORSPreflight();

  const clientIP = getClientIP(req);
  const rateLimitResult = checkRateLimit(clientIP, RATE_LIMIT_CONFIG);
  if (!rateLimitResult.allowed) return rateLimitResponse(rateLimitResult);

  try {
    // ── Auth ─────────────────────────────────────────────────────────────────
    const authHeader = req.headers.get("Authorization");
    if (!authHeader?.startsWith("Bearer ")) {
      return errorResponse("UNAUTHORIZED", "Missing or invalid Authorization header", 401);
    }
    const token = authHeader.slice(7);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // Verify JWT and get calling user
    const { data: userData, error: userError } = await supabase.auth.getUser(token);
    if (userError || !userData?.user) {
      return errorResponse("UNAUTHORIZED", "Invalid token", 401);
    }
    const userId = userData.user.id;

    // Resolve driver record
    const { data: driverRow, error: driverError } = await supabase
      .from("drivers")
      .select("id, first_name, last_name")
      .eq("user_id", userId)
      .single();

    if (driverError || !driverRow) {
      return errorResponse("FORBIDDEN", "Driver profile not found", 403);
    }
    const driverId = driverRow.id;

    // ── Parse body ───────────────────────────────────────────────────────────
    let body: {
      trip_id: string;
      action?: string | null;
      driver_lat?: number | null;
      driver_lng?: number | null;
    };
    try {
      body = await req.json();
    } catch {
      return errorResponse("INVALID_BODY", "Request body must be JSON", 400);
    }

    const { trip_id, driver_lat, driver_lng } = body;
    const action = String(body.action ?? "check_in").trim().toLowerCase();

    if (!trip_id || typeof trip_id !== "string") {
      return errorResponse("VALIDATION_ERROR", "trip_id is required", 400);
    }

    // ── Fetch trip ───────────────────────────────────────────────────────────
    const { data: trip, error: tripError } = await supabase
      .from("trips")
      .select(
        "id, status, scheduled_status, is_scheduled, dispatch_mode, driver_id, confirmed_driver_id, scheduled_at, pickup_latitude, pickup_longitude, passenger_id, pickup_address, scheduled_committed_at, driver_checked_in_at, scheduled_ack_status, scheduled_ack_deadline_at, scheduled_ack_driver_id, scheduled_ack_nonce",
      )
      .eq("id", trip_id)
      .single();

    if (tripError || !trip) {
      return errorResponse("NOT_FOUND", "Trip not found", 404);
    }

    // ── Guard 1: terminal state ───────────────────────────────────────────────
    const TERMINAL_STATUSES = new Set([
      "completed", "cancelled", "customer_cancelled", "driver_cancelled",
      "no_show", "expired_no_driver", "expired",
    ]);
    if (TERMINAL_STATUSES.has(trip.status)) {
      return errorResponse("INVALID_STATE", `Trip is already ${trip.status}`, 409);
    }

    // ── Guard 2: driver owns this trip ────────────────────────────────────────
    const isConfirmedDriver = trip.confirmed_driver_id === driverId;
    const isAssignedDriver = trip.driver_id === driverId;
    if (!isConfirmedDriver && !isAssignedDriver) {
      return errorResponse("FORBIDDEN", "You are not assigned to this trip", 403);
    }

    // Idempotent: if already en_route (Phase 4 JIT auto-activation), return success.
    if (trip.scheduled_status === "driver_en_route" || trip.status === "en_route_to_pickup") {
      return successResponse({ success: true, already_checked_in: true, activated: true });
    }

    // ── Guard 3: valid check-in / activation state ────────────────────────────
    // Phase 4 prefers automatic JIT activation; start_journey remains for
    // awaiting_activation_accept rows (legacy mid-flight / Phase 5 ack path).
    const CHECKIN_ALLOWED_STATUSES = new Set([
      "scheduled_committed",
      "driver_assigned",
      "awaiting_activation_accept",
      "en_route_to_pickup",
    ]);
    if (!CHECKIN_ALLOWED_STATUSES.has(trip.scheduled_status ?? "")) {
      return errorResponse(
        "INVALID_STATE",
        `Cannot check in — trip is in state: ${trip.scheduled_status}`,
        409,
      );
    }

    // Activation Accept = NRO Accept while armed (Driver sends start_journey).
    // Plain check_in never activates.
    const wantsActivation =
      action === "start_journey" &&
      trip.scheduled_status === "awaiting_activation_accept";
    const isCheckInOnly = !wantsActivation;

    // ── Guard 4: check-in time window (skip for activation NRO Accept) ────────
    const now = new Date();
    const nowMs = now.getTime();
    const pickupMs = Date.parse(trip.scheduled_at);
    if (isCheckInOnly) {
      const windowOpensMs = pickupMs - CHECKIN_WINDOW_OPENS_MINUTES_BEFORE_PICKUP * 60_000;
      const windowClosesMs = pickupMs + CHECKIN_WINDOW_GRACE_AFTER_PICKUP_MINUTES * 60_000;

      if (nowMs < windowOpensMs) {
        const minutesUntilWindow = Math.ceil((windowOpensMs - nowMs) / 60_000);
        return errorResponse(
          "TOO_EARLY",
          `Check-in window opens in ${minutesUntilWindow} minutes.`,
          409,
        );
      }
      if (nowMs > windowClosesMs) {
        return errorResponse(
          "WINDOW_CLOSED",
          "Check-in window has closed. The trip may have expired.",
          409,
        );
      }
    }

    // ── Guard 5: proximity check (skip for activation NRO Accept) ─────────────
    if (
      isCheckInOnly &&
      driver_lat != null && driver_lng != null &&
      trip.pickup_latitude != null && trip.pickup_longitude != null
    ) {
      const distanceKm = haversineKm(
        driver_lat, driver_lng,
        trip.pickup_latitude, trip.pickup_longitude,
      );
      const distanceMetres = distanceKm * 1000;

      if (distanceMetres > MAX_CHECKIN_RADIUS_METRES) {
        return errorResponse(
          "TOO_FAR",
          `You must be within ${MAX_CHECKIN_RADIUS_METRES}m of the pickup to check in. Current distance: ${Math.round(distanceMetres)}m.`,
          409,
        );
      }
    }

    // ── All guards passed ────────────────────────────────────────────────────
    if (isCheckInOnly) {
      // Commitment Policy check-in removed — activation is NRO Accept only.
      return errorResponse(
        "CHECKIN_REMOVED",
        "Scheduled check-in was removed. Wait for the Scheduled Ride offer at activation, then Accept.",
        410,
      );
    }

    // Phase 5: Heading to Pickup = departure acknowledgement (not a second booking Accept).
    // Reject after ack deadline + grace so timeout rescue wins the race cleanly.
    const { data: ackSettings } = await supabase
      .from("global_dispatch_settings")
      .select(
        "scheduled_departure_ack_enabled, scheduled_departure_ack_seconds, scheduled_departure_ack_grace_seconds",
      )
      .eq("singleton", true)
      .maybeSingle();
    const ackCfg = resolveDepartureAckConfig(ackSettings ?? {});
    const ackStatus = (trip as { scheduled_ack_status?: string }).scheduled_ack_status;
    const ackDeadlineAt = (trip as { scheduled_ack_deadline_at?: string })
      .scheduled_ack_deadline_at;
    if (
      ackStatus === "pending" &&
      !canAcknowledgeDeparture({
        nowMs,
        deadlineMs: ackDeadlineAt ? Date.parse(String(ackDeadlineAt)) : null,
        ackStatus,
      })
    ) {
      return errorResponse(
        "ACK_EXPIRED",
        "Departure acknowledgement window has expired.",
        409,
      );
    }

    // Stale ack from a replaced/reassigned driver must not reclaim the booking.
    const ackDriverId = String(
      (trip as { scheduled_ack_driver_id?: string }).scheduled_ack_driver_id ?? "",
    ).trim();
    if (ackDriverId && ackDriverId !== driverId) {
      return errorResponse(
        "ACK_DRIVER_MISMATCH",
        "Departure acknowledgement is not valid for this driver.",
        409,
      );
    }

    const nowIso = now.toISOString();
    const ackFields = ackStatus === "pending" ||
        (ackCfg.enabled && String(trip.scheduled_status) === "awaiting_activation_accept")
      ? buildDepartureAckAcknowledgedFields({ nowIso })
      : {};

    // Strict CAS: pending ack + confirmed driver + still before deadline when stamped.
    let activateQuery = supabase
      .from("trips")
      .update({
        driver_id: driverId,
        status: "en_route_to_pickup",
        scheduled_status: "driver_en_route",
        driver_checked_in_at: trip.driver_checked_in_at ?? nowIso,
        scheduled_jit_activated_at: nowIso,
        scheduled_jit_activation_source: "departure_ack",
        updated_at: nowIso,
        ...ackFields,
      })
      .eq("id", trip_id)
      .eq("scheduled_status", "awaiting_activation_accept")
      .eq("confirmed_driver_id", driverId)
      .is("driver_id", null);

    if (ackStatus === "pending") {
      activateQuery = activateQuery.eq("scheduled_ack_status", "pending");
      if (ackDeadlineAt) {
        // Reject late ack even if worker has not converted yet.
        activateQuery = activateQuery.gt(
          "scheduled_ack_deadline_at",
          nowIso,
        );
      }
    }

    const { data: activatedRows, error: updateError } = await activateQuery
      .select("id");

    if (updateError) {
      console.error("[scheduled-checkin] Update failed:", updateError);
      return errorResponse("DATABASE_ERROR", updateError.message, 500);
    }
    if (!activatedRows?.length) {
      return errorResponse(
        "INVALID_STATE",
        "Heading to Pickup requires an active departure acknowledgement. The window may have expired.",
        409,
      );
    }

    // Mark the activation NRO accepted so STEP 1a rescue does not false-release.
    await supabase
      .from("ride_offers")
      .update({
        status: "accepted",
        responded_at: now.toISOString(),
        updated_at: now.toISOString(),
      })
      .eq("trip_id", trip_id)
      .eq("driver_id", driverId)
      .in("status", ["pending", "offered", "countered"]);

    console.log("SCHEDULED_DEPARTURE_ACK_SUCCESS", {
      trip_id,
      driver_id: driverId,
      scheduled_at: trip.scheduled_at,
      action: "heading_to_pickup",
      driver_lat,
      driver_lng,
      pickup_lat: trip.pickup_latitude,
      pickup_lng: trip.pickup_longitude,
    });

    // CN1: durable en-route intent on path; FCM async (no sync provider).
    if (trip.passenger_id) {
      const driverName = driverRow.first_name?.trim() ?? "Your driver";
      const title = "Your driver is on the way";
      const body =
        `${driverName} is heading to your pickup at ${trip.pickup_address ?? "your location"}.`;
      try {
        const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
          kind: "driver_en_route",
          tripId: trip_id,
          passengerId: String(trip.passenger_id),
          assignmentKey: driverId,
          confirmedDriverId: driverId,
          title,
          body,
          source: "scheduled-checkin:heading_to_pickup",
        });
        if (intent.ok) {
          scheduleEdgeBackground(async () => {
            await deliverCustomerLifecycleNotify(supabase, {
              notificationId: intent.notificationId,
              title,
              body,
            });
          }, "scheduled_checkin_en_route_notify");
        }
      } catch (notifErr) {
        console.warn("[scheduled-checkin] Customer notification failed:", notifErr);
      }
    }

    return successResponse({ success: true, checked_in: true, activated: true });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : "Internal server error";
    console.error("[scheduled-checkin] Error:", err);
    return errorResponse("INTERNAL_ERROR", msg, 500);
  }
});
