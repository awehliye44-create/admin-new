/**
 * Customer trip-lifecycle push — single producer path via send-trip-notification.
 *
 * Canonical events: driver_assigned | driver_arrived | trip_started |
 * intermediate_stop_arrived | next_leg_started | trip_completed | trip_cancelled.
 *
 * Do not overload driver_arrived (pickup) or trip_started (initial start).
 * Do not send trip_cancelled for searching_new_driver rematch.
 * Do not fan out tokens here — send-trip-notification uses the authoritative
 * Customer device-token resolver.
 *
 * Also schedules best-effort Live Trip projection publish (ActivityKit / Android
 * Live Update). Presentation delivery never gates this notify path.
 */
import { publishCustomerLiveTripBestEffort } from "./publishCustomerLiveTripBestEffort.ts";

export const CUSTOMER_TRIP_LIFECYCLE_EVENTS = [
  "driver_assigned",
  "driver_arrived",
  "trip_started",
  "intermediate_stop_arrived",
  "next_leg_started",
  "trip_completed",
  "trip_cancelled",
] as const;

export type CustomerTripLifecycleEvent =
  (typeof CUSTOMER_TRIP_LIFECYCLE_EVENTS)[number];

import {
  customerAlertSoundProfile,
  resolveCustomerAlertSoundKey,
  type CustomerAlertSoundKey,
} from "./customerAlertSoundContract.ts";

const EVENT_ALIASES: Record<string, string> = {
  trip_accepted: "driver_assigned",
  new_driver_assigned: "driver_assigned",
  stacked_driver_assigned: "driver_assigned",
  no_show: "trip_cancelled",
};

export function canonicalizeCustomerTripNotificationEvent(event: string): string {
  const trimmed = event.trim();
  return EVENT_ALIASES[trimmed] ?? trimmed;
}

/**
 * Native delivery profile — SINGLE SOURCE: `customerAlertSoundContract.ts`.
 * The former per-file channel / sound / category / interruption tables were
 * divergent (fare_updated → payment_status in one, general in another) and are
 * gone. Admin Alert Sounds key is `customerAlertSoundKeyForEvent(event)`.
 */
export function customerAlertSoundKeyForEvent(event: string): CustomerAlertSoundKey {
  return resolveCustomerAlertSoundKey(canonicalizeCustomerTripNotificationEvent(event));
}

export function customerAndroidChannelIdForEvent(event: string): string {
  return customerAlertSoundProfile(canonicalizeCustomerTripNotificationEvent(event))
    .androidChannelId;
}

/** Android res/raw bootstrap fallback (channel sound is Admin-synced on device). */
export function customerAndroidSoundForEvent(event: string): string {
  return customerAlertSoundProfile(canonicalizeCustomerTripNotificationEvent(event))
    .androidRawSound;
}

/** Exact local iOS filename for aps.sound (Library/Sounds Admin copy or bundle). */
export function customerIosSoundFileForEvent(event: string): string {
  return customerAlertSoundProfile(canonicalizeCustomerTripNotificationEvent(event))
    .iosSoundFile;
}

export function customerIosCategoryIdForEvent(event: string): string {
  return customerAlertSoundProfile(canonicalizeCustomerTripNotificationEvent(event))
    .iosCategory;
}

/**
 * Match Customer alertEventRegistry iosInterruptionLevel.
 * Do NOT map every FCM "high" priority to time-sensitive — driver_assigned is
 * `active`. Sending time-sensitive without the iOS entitlement (or against
 * Focus policy for assigned) muted MK-260923-016 background alerts.
 */
export function customerIosInterruptionLevelForEvent(
  event: string,
): "active" | "time-sensitive" {
  // Per-type overrides live on the raw type (driver_approaching etc.) before canonicalisation.
  return customerAlertSoundProfile(event.trim()).iosInterruptionLevel;
}

/**
 * Kept for call-site compatibility. Push delivery no longer uses
 * `supabase.functions.invoke` — that forwards the *incoming* Edge request
 * Authorization (Driver JWT on accept-offer), and send-trip-notification
 * requires the exact service-role Bearer (MK-260923-017 silent BG assign).
 */
// deno-lint-ignore ban-types
type InvokeClient = object;

type ExpireNotifyClient = {
  rpc: (
    name: string,
    args: Record<string, unknown>,
  ) => Promise<{ data: unknown; error: { message?: string } | null }>;
  from: (table: string) => {
    select: (cols: string) => {
      eq: (
        col: string,
        val: string,
      ) => {
        maybeSingle: () => Promise<{
          data: { passenger_id?: string | null } | null;
        }>;
      };
    };
  };
};

function serviceRoleNotifyHeaders(serviceRoleKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${serviceRoleKey}`,
    apikey: serviceRoleKey,
  };
}

/**
 * Fire-and-forget Customer lifecycle push after authoritative DB success.
 * Failures must not roll back the trip mutation.
 *
 * Uses explicit service-role fetch (same convention as
 * invokeAutoDispatchWithServiceRole) — never `functions.invoke` from a
 * Driver/Customer-authenticated Edge request.
 */
export type NotifyCustomerTripLifecycleResult = {
  httpOk: boolean;
  sent: number | null;
  reason: string | null;
  skipped?: boolean;
};

export async function notifyCustomerTripLifecycle(
  _supabase: InvokeClient,
  input: {
    userId?: string | null;
    passengerId?: string | null;
    tripId: string;
    event: CustomerTripLifecycleEvent | string;
    title?: string;
    body?: string;
    fareDisplay?: string;
    driverName?: string;
    /** Intermediate progression identity (hint only — Customer hydrates from backend). */
    stopIndex?: number | null;
    /** Override default `${canonicalEvent}-${tripId}` when a second alert for same trip is required. */
    notificationId?: string;
    /** Override deep-link path (e.g. scheduled preconfirm → /account/rides). */
    path?: string | null;
  },
): Promise<NotifyCustomerTripLifecycleResult> {
  const userId = (input.userId ?? input.passengerId ?? "").trim();
  const tripId = input.tripId.trim();
  if (!userId || !tripId) {
    return { httpOk: false, sent: null, reason: "missing_ids", skipped: true };
  }
  const event = canonicalizeCustomerTripNotificationEvent(input.event);
  const stopIndex =
    typeof input.stopIndex === "number" && Number.isFinite(input.stopIndex)
      ? Math.trunc(input.stopIndex)
      : null;
  const pathOverride =
    typeof input.path === "string" && input.path.startsWith("/")
      ? input.path.trim()
      : null;

  const supabaseUrl = (Deno.env.get("SUPABASE_URL") ?? "").replace(/\/$/, "");
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!supabaseUrl || !serviceRoleKey) {
    console.warn("[notifyCustomerTripLifecycle] send-trip-notification failed", {
      event,
      trip_id: tripId,
      stop_index: stopIndex,
      message: "SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY missing",
    });
    return { httpOk: false, sent: null, reason: "missing_env" };
  }

  const body: Record<string, unknown> = {
    userId,
    tripId,
    event,
    notificationId: (input.notificationId ?? `${event}-${tripId}`).trim(),
    ...(input.title ? { title: input.title } : {}),
    ...(input.body ? { body: input.body } : {}),
    ...(input.fareDisplay ? { fareDisplay: input.fareDisplay } : {}),
    ...(input.driverName ? { driverName: input.driverName } : {}),
    ...(stopIndex != null ? { stopIndex, stop_index: stopIndex } : {}),
    ...(pathOverride ? { path: pathOverride, screen: pathOverride } : {}),
  };

  try {
    const response = await fetch(
      `${supabaseUrl}/functions/v1/send-trip-notification`,
      {
        method: "POST",
        headers: serviceRoleNotifyHeaders(serviceRoleKey),
        body: JSON.stringify(body),
      },
    );
    const rawText = await response.text();
    let parsed: Record<string, unknown> | null = null;
    if (rawText) {
      try {
        const json = JSON.parse(rawText);
        parsed = json && typeof json === "object" && !Array.isArray(json)
          ? json as Record<string, unknown>
          : null;
      } catch {
        parsed = null;
      }
    }

    const sent = typeof parsed?.sent === "number" ? parsed.sent : null;
    const reason = typeof parsed?.reason === "string" ? parsed.reason : null;

    if (!response.ok) {
      console.warn("[notifyCustomerTripLifecycle] send-trip-notification failed", {
        event,
        trip_id: tripId,
        stop_index: stopIndex,
        http_status: response.status,
        message: typeof parsed?.error === "string"
          ? parsed.error
          : rawText.slice(0, 200) || `HTTP ${response.status}`,
      });
      return { httpOk: false, sent, reason: reason ?? "http_not_ok" };
    }

    console.log("[customer_trip_lifecycle_emitted]", {
      event,
      trip_id: tripId,
      stop_index: stopIndex,
      http_status: response.status,
      sent,
      reason,
    });
    return { httpOk: true, sent, reason };
  } catch (error) {
    console.warn("[notifyCustomerTripLifecycle] send-trip-notification failed", {
      event,
      trip_id: tripId,
      stop_index: stopIndex,
      message: error instanceof Error ? error.message : String(error),
    });
    return { httpOk: false, sent: null, reason: "fetch_threw" };
  } finally {
    // Independent of alert delivery — Live Trip projection fanout is best-effort.
    publishCustomerLiveTripBestEffort(tripId);
  }
}

/**
 * SSOT search-exhaust expire + durable release intent stamp + Customer notify.
 * Use wherever expire_trip_when_search_exhausted runs so Edge RPC sites
 * cannot mute the Customer cancelled WAV.
 *
 * #CUST-BOOK durable release: stamp payment_sessions.metadata before notify;
 * kick dispose asynchronously (never block Customer outcome on Revolut).
 * sweep-revolut-stale-holds remains recovery for crash / timeout / concurrency.
 */
export async function expireTripWhenSearchExhaustedAndNotifyCustomer(
  supabase: ExpireNotifyClient,
  input: { tripId: string; passengerId?: string | null },
): Promise<{ expired: boolean; rpcError?: string }> {
  const tripId = input.tripId.trim();
  if (!tripId) return { expired: false, rpcError: "missing_trip_id" };

  const { data, error } = await supabase.rpc("expire_trip_when_search_exhausted", {
    p_trip_id: tripId,
  });
  if (error) {
    return { expired: false, rpcError: error.message ?? "expire_rpc_failed" };
  }
  if (data !== true) {
    return { expired: false };
  }

  // Durable release intent — must survive crash before dispose kick.
  let releaseHasOrder = false;
  try {
    const {
      stampSearchExhaustedReleaseIntent,
      kickSearchExhaustedReleaseDispose,
    } = await import("./searchExhaustedPaymentReleaseSSOT.ts");
    const stamp = await stampSearchExhaustedReleaseIntent(
      supabase as unknown as Parameters<typeof stampSearchExhaustedReleaseIntent>[0],
      { tripId },
    );
    releaseHasOrder = Boolean(stamp.providerOrderId) && !stamp.nullOrder;
    if (stamp.nullOrder) {
      console.warn("[expireTrip] authorised_without_provider_order after expire", {
        trip_id: tripId,
        session_id: stamp.sessionId,
      });
    }
    // Async kick — Customer notify must not await Revolut.
    kickSearchExhaustedReleaseDispose(
      supabase as unknown as Parameters<typeof kickSearchExhaustedReleaseDispose>[0],
      { tripId, hasProviderOrderId: releaseHasOrder },
    );
  } catch (stampErr) {
    console.warn("[expireTrip] release stamp/kick failed (sweep recovers)", {
      trip_id: tripId,
      error: stampErr instanceof Error ? stampErr.message : String(stampErr),
    });
  }

  let passengerId =
    typeof input.passengerId === "string" && input.passengerId.trim()
      ? input.passengerId.trim()
      : null;
  if (!passengerId) {
    try {
      const { data: trip } = await supabase
        .from("trips")
        .select("passenger_id")
        .eq("id", tripId)
        .maybeSingle();
      if (typeof trip?.passenger_id === "string" && trip.passenger_id.trim()) {
        passengerId = trip.passenger_id.trim();
      }
    } catch {
      // non-fatal — expire already succeeded
    }
  }

  if (passengerId) {
    const { persistAndDeliverCustomerTripCancelled } = await import(
      "./customerLifecycleNotifyDurable.ts"
    );
    await persistAndDeliverCustomerTripCancelled(supabase, {
      tripId,
      passengerId,
      actor: "search_exhausted",
      source: "expireTripWhenSearchExhaustedAndNotifyCustomer",
      rematchSearching: false,
    });
  }

  return { expired: true };
}
