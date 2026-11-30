/**
 * CN2 approaching + CN3 scheduled 15-min reminder — durable intents, async deliver.
 * Reuses existing GPS / route-cache ETA — never calls Mapbox/Google.
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import { decideDriverApproachingEligibility } from "../../_shared/customerApproachingNotifySSOT.ts";
import {
  deliverCustomerLifecycleNotify,
  persistCustomerLifecycleNotifyIntent,
} from "../../_shared/customerLifecycleNotifyDurable.ts";
import {
  driverApproachingCopy,
  scheduledReminder15mCopy,
} from "../../_shared/customerLifecycleNotifyDurableSSOT.ts";
import { decideScheduledReminder15mEligibility } from "../../_shared/customerScheduledReminderSSOT.ts";
import {
  peekTripRouteCacheLeg,
  resolveAuthoritativeLiveTripEta,
} from "../../publish-customer-live-trip/lib/customerLiveTripEtaSSOT.ts";

export async function runCustomerApproachingNotifyPass(
  supabase: SupabaseClient,
  input: { nowMs: number; limit?: number },
): Promise<{
  scanned: number;
  claimed: number;
  delivered: number;
  skipReasons: Record<string, number>;
}> {
  const limit = Math.max(1, Math.min(40, input.limit ?? 20));
  const { data: rows } = await supabase
    .from("trips")
    .select(
      "id, status, passenger_id, driver_id, confirmed_driver_id, pickup_latitude, pickup_longitude, arrived_at, last_eta_minutes, last_eta_calculated_at",
    )
    .in("status", ["en_route_to_pickup", "en_route"])
    .not("driver_id", "is", null)
    .not("passenger_id", "is", null)
    .is("arrived_at", null)
    .order("updated_at", { ascending: false })
    .limit(limit);

  let scanned = 0;
  let claimed = 0;
  let delivered = 0;
  const skipReasons: Record<string, number> = {};
  const bumpSkip = (reason: string) => {
    skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
  };
  for (const trip of rows ?? []) {
    scanned += 1;
    const tripId = String(trip.id ?? "").trim();
    const passengerId = String(trip.passenger_id ?? "").trim();
    const driverId = String(trip.driver_id ?? trip.confirmed_driver_id ?? "").trim();
    if (!tripId || !passengerId || !driverId) {
      bumpSkip("missing_ids");
      continue;
    }

    const { data: live } = await supabase
      .from("trip_driver_live_location")
      .select("latitude, longitude, gps_recorded_at")
      .eq("trip_id", tripId)
      .eq("driver_id", driverId)
      .order("gps_recorded_at", { ascending: false })
      .limit(1)
      .maybeSingle();

    const gpsMs = live?.gps_recorded_at
      ? Date.parse(String(live.gps_recorded_at))
      : NaN;
    const gpsAgeMs = Number.isFinite(gpsMs) ? input.nowMs - gpsMs : null;

    const cached = await peekTripRouteCacheLeg(supabase, tripId, "driver_to_pickup");
    const eta = resolveAuthoritativeLiveTripEta({
      lifecycleStage: "heading_to_pickup",
      showDriver: true,
      nowMs: input.nowMs,
      cachedRoute: cached,
      lastEtaMinutes: trip.last_eta_minutes,
      lastEtaCalculatedAt: trip.last_eta_calculated_at,
    });

    const gate = decideDriverApproachingEligibility({
      tripStatus: trip.status,
      arrivedAt: trip.arrived_at,
      driverLat: live?.latitude,
      driverLng: live?.longitude,
      pickupLat: trip.pickup_latitude,
      pickupLng: trip.pickup_longitude,
      gpsAgeMs,
      etaMinutes: eta.etaMinutes,
      etaFresh: eta.fresh,
      nowMs: input.nowMs,
    });
    if (!gate.eligible) {
      bumpSkip(gate.reason);
      continue;
    }

    const copy = driverApproachingCopy();
    const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
      kind: "driver_approaching",
      tripId,
      passengerId,
      assignmentKey: driverId,
      confirmedDriverId: driverId,
      title: copy.title,
      body: copy.body,
      path: "/booking/driver-accepted",
      source: "scheduled-dispatch:cn2_approaching",
      nowMs: input.nowMs,
    });
    if (!intent.ok) {
      bumpSkip(`persist_${intent.reason}`);
      continue;
    }
    claimed += 1;
    if (intent.mode === "existing") {
      // Already claimed — reclaim will deliver if pending; do not double-send here
      // unless still pending (deliver is idempotent for terminal).
    }
    const result = await deliverCustomerLifecycleNotify(supabase, {
      notificationId: intent.notificationId,
      title: copy.title,
      body: copy.body,
      path: "/booking/driver-accepted",
      nowMs: input.nowMs,
    });
    if (result.status === "sent") delivered += 1;
  }
  return { scanned, claimed, delivered, skipReasons };
}

export async function runCustomerScheduledReminder15mPass(
  supabase: SupabaseClient,
  input: { nowMs: number; limit?: number },
): Promise<{
  scanned: number;
  claimed: number;
  delivered: number;
  skipReasons: Record<string, number>;
}> {
  const limit = Math.max(1, Math.min(40, input.limit ?? 20));
  const minAt = new Date(input.nowMs + 14 * 60_000).toISOString();
  const maxAt = new Date(input.nowMs + 16 * 60_000).toISOString();

  const { data: rows } = await supabase
    .from("trips")
    .select(
      "id, status, scheduled_status, passenger_id, scheduled_at, is_scheduled, confirmed_driver_id, driver_id",
    )
    .eq("is_scheduled", true)
    .not("passenger_id", "is", null)
    .gte("scheduled_at", minAt)
    .lte("scheduled_at", maxAt)
    .order("scheduled_at", { ascending: true })
    .limit(limit);

  let scanned = 0;
  let claimed = 0;
  let delivered = 0;
  const skipReasons: Record<string, number> = {};
  const bumpSkip = (reason: string) => {
    skipReasons[reason] = (skipReasons[reason] ?? 0) + 1;
  };
  const copy = scheduledReminder15mCopy();

  for (const trip of rows ?? []) {
    scanned += 1;
    const gate = decideScheduledReminder15mEligibility({
      status: trip.status,
      scheduledStatus: trip.scheduled_status,
      scheduledAt: trip.scheduled_at,
      isScheduled: trip.is_scheduled,
      nowMs: input.nowMs,
    });
    if (!gate.eligible) {
      bumpSkip(gate.reason);
      continue;
    }

    const tripId = String(trip.id ?? "").trim();
    const passengerId = String(trip.passenger_id ?? "").trim();
    if (!tripId || !passengerId) {
      bumpSkip("missing_ids");
      continue;
    }

    const intent = await persistCustomerLifecycleNotifyIntent(supabase, {
      kind: "scheduled_reminder_15m",
      tripId,
      passengerId,
      scheduledAt: trip.scheduled_at,
      title: copy.title,
      body: copy.body,
      path: "/account/rides",
      source: "scheduled-dispatch:cn3_reminder_15m",
      nowMs: input.nowMs,
    });
    if (!intent.ok) {
      bumpSkip(`persist_${intent.reason}`);
      continue;
    }
    claimed += 1;
    const result = await deliverCustomerLifecycleNotify(supabase, {
      notificationId: intent.notificationId,
      title: copy.title,
      body: copy.body,
      path: "/account/rides",
      nowMs: input.nowMs,
    });
    if (result.status === "sent") delivered += 1;
  }
  return { scanned, claimed, delivered, skipReasons };
}
