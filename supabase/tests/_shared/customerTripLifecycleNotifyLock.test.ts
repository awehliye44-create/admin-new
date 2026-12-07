/**
 * Customer trip lifecycle notification lock.
 *
 * Canonical events + per-event Android channels + bundled iOS WAV +
 * authoritative token. Rematch must not send trip_cancelled.
 *
 * Run: deno test --allow-read supabase/tests/_shared/customerTripLifecycleNotifyLock.test.ts
 */
import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  canonicalizeCustomerTripNotificationEvent,
  customerAlertSoundKeyForEvent,
  customerAndroidChannelIdForEvent,
  customerAndroidSoundForEvent,
  customerIosInterruptionLevelForEvent,
  customerIosSoundFileForEvent,
} from "../../functions/_shared/customerTripLifecycleNotify.ts";

const FUNCTIONS_ROOT = new URL("../../functions/", import.meta.url);

const read = async (rel: string) => {
  // Paths historically assumed this lock lived under functions/_shared/.
  const cleaned = rel.replace(/^\.\//, "_shared/").replace(/^\.\.\//, "");
  return await Deno.readTextFile(new URL(cleaned, FUNCTIONS_ROOT));
};

Deno.test("arrive_stop / drive_to_next emit after DB success; notify failure is non-blocking", async () => {
  const stop = await Deno.readTextFile(
    new URL("../../functions/stop-workflow/index.ts", import.meta.url),
  );
  const helper = await Deno.readTextFile(
    new URL("../../functions/_shared/customerTripLifecycleNotify.ts", import.meta.url),
  );

  // Push only after arrival mark / next-leg advance succeeds (CN1 kind + P2).
  const arriveIdx = stop.indexOf("ARRIVE_STOP success at index");
  const arriveNotifyIdx = stop.indexOf('kind: "intermediate_stop_arrived"', arriveIdx);
  assertEquals(arriveIdx >= 0 && arriveNotifyIdx > arriveIdx, true);

  // Idempotent arrive_stop / drive_to_next still wake Customer (stable CN1 id).
  const idempotentArriveIdx = stop.indexOf("Already arrived at stop (idempotent)");
  const idempotentArriveNotifyIdx = stop.indexOf(
    'kind: "intermediate_stop_arrived"',
    idempotentArriveIdx,
  );
  assertEquals(
    idempotentArriveIdx >= 0 &&
      idempotentArriveNotifyIdx > idempotentArriveIdx &&
      (arriveIdx < 0 || idempotentArriveNotifyIdx < arriveIdx),
    true,
  );
  const idempotentNextIdx = stop.indexOf("drive_to_next idempotent — stop already advanced");
  const idempotentNextNotifyIdx = stop.indexOf('kind: "next_leg_started"', idempotentNextIdx);
  assertEquals(
    idempotentNextIdx >= 0 &&
      idempotentNextNotifyIdx > idempotentNextIdx &&
      idempotentNextNotifyIdx < stop.indexOf("NEXT_STOP success:"),
    true,
  );

  const nextIdx = stop.indexOf("NEXT_STOP success:");
  const nextNotifyIdx = stop.indexOf('kind: "next_leg_started"', nextIdx);
  assertEquals(nextIdx >= 0 && nextNotifyIdx > nextIdx, true);

  // CN1 durable persist + deliver (stable ids in SSOT, not inline templates).
  assertStringIncludes(stop, "persistCustomerLifecycleNotifyIntent");
  assertStringIncludes(stop, "deliverCustomerLifecycleNotify");

  // Failures must not roll back trip mutation.
  assertStringIncludes(helper, "send-trip-notification failed");
  assertStringIncludes(helper, "customer_trip_lifecycle_emitted");
  assertStringIncludes(helper, "stopIndex");
  // Edge-to-Edge must use explicit service-role Bearer (never functions.invoke —
  // that forwards Driver JWT from accept-offer and 403s send-trip-notification).
  assertStringIncludes(helper, "/functions/v1/send-trip-notification");
  assertStringIncludes(helper, "SUPABASE_SERVICE_ROLE_KEY");
  assertStringIncludes(helper, "Authorization: `Bearer ${serviceRoleKey}`");
  assertEquals(helper.includes('functions.invoke("send-trip-notification"'), false);
});

Deno.test("intermediate stop lifecycle events are registered and not aliases of pickup", () => {
  assertEquals(
    canonicalizeCustomerTripNotificationEvent("intermediate_stop_arrived"),
    "intermediate_stop_arrived",
  );
  assertEquals(
    canonicalizeCustomerTripNotificationEvent("next_leg_started"),
    "next_leg_started",
  );
  // Admin-synced general channel — `onecab_customer_updates_v1` is the bootstrap
  // default channel the app never re-syncs from Admin (audit 2026-12-06).
  assertEquals(
    customerAndroidChannelIdForEvent("intermediate_stop_arrived"),
    "onecab_customer_general_v1",
  );
  assertEquals(
    customerAndroidChannelIdForEvent("next_leg_started"),
    "onecab_customer_general_v1",
  );
  assertEquals(customerAlertSoundKeyForEvent("intermediate_stop_arrived"), "general_notification");
  assertEquals(customerAlertSoundKeyForEvent("next_leg_started"), "general_notification");
  // Must not overload pickup arrival channel.
  assertEquals(
    customerAndroidChannelIdForEvent("driver_arrived"),
    "onecab_driver_arrived_v1",
  );
});

Deno.test("canonical aliases resolve to one registry key", () => {
  assertEquals(canonicalizeCustomerTripNotificationEvent("trip_accepted"), "driver_assigned");
  assertEquals(canonicalizeCustomerTripNotificationEvent("new_driver_assigned"), "driver_assigned");
  assertEquals(canonicalizeCustomerTripNotificationEvent("stacked_driver_assigned"), "driver_assigned");
  assertEquals(canonicalizeCustomerTripNotificationEvent("no_show"), "trip_cancelled");
  assertEquals(canonicalizeCustomerTripNotificationEvent("trip_cancelled"), "trip_cancelled");
});

Deno.test("per-event Android channels and bundled sounds", () => {
  assertEquals(customerAndroidChannelIdForEvent("driver_assigned"), "onecab_driver_assigned_v1");
  assertEquals(customerAndroidChannelIdForEvent("trip_completed"), "onecab_trip_completed_v1");
  assertEquals(customerAndroidChannelIdForEvent("trip_cancelled"), "onecab_trip_cancelled_v1");
  assertEquals(customerAndroidSoundForEvent("driver_assigned"), "driver_assigned");
  assertEquals(customerAndroidSoundForEvent("trip_completed"), "trip_completed");
  assertEquals(customerAndroidSoundForEvent("trip_cancelled"), "trip_cancelled");
  assertEquals(customerIosSoundFileForEvent("driver_assigned"), "driver_assigned.wav");
  assertEquals(customerIosSoundFileForEvent("trip_completed"), "trip_completed.wav");
  assertEquals(customerIosSoundFileForEvent("trip_cancelled"), "trip_cancelled.wav");
});

Deno.test("iOS interruption-level matches Customer registry (not blanket high→time-sensitive)", () => {
  assertEquals(customerIosInterruptionLevelForEvent("driver_assigned"), "active");
  assertEquals(customerIosInterruptionLevelForEvent("trip_accepted"), "active");
  assertEquals(customerIosInterruptionLevelForEvent("driver_arrived"), "time-sensitive");
  assertEquals(customerIosInterruptionLevelForEvent("trip_started"), "time-sensitive");
  assertEquals(customerIosInterruptionLevelForEvent("trip_completed"), "active");
  assertEquals(customerIosInterruptionLevelForEvent("trip_cancelled"), "time-sensitive");
});

Deno.test("send-trip-notification uses WAV, per-event channels, authoritative token", async () => {
  const src = await read("../send-trip-notification/index.ts");
  assertStringIncludes(src, 'trip_cancelled:');
  assertStringIncludes(src, "resolveCustomerAuthoritativeToken");
  // Live FCM SA is GOOGLE_SERVICE_ACCOUNT_JSON (Driver/VoIP); FCM_* alone is unset.
  assertStringIncludes(src, "GOOGLE_SERVICE_ACCOUNT_JSON");
  assertStringIncludes(src, "FCM_SERVICE_ACCOUNT_JSON");
  assertStringIncludes(src, "assertCronOrServiceRoleAuth");
  assertEquals(src.includes('sound: priority === \'high\' ? \'default\''), false);
  assertEquals(src.includes('sound: "default"'), false);
  assertEquals(src.includes("channel_id: 'trip_updates'"), false);
  assertEquals(src.includes("'critical_alerts'"), false);
  assertEquals(src.includes("'post_trip'"), false);
  assertStringIncludes(src, "customerAndroidChannelIdForEvent");
  assertStringIncludes(src, "customerIosSoundFileForEvent");
  assertStringIncludes(src, "customerIosCategoryIdForEvent");
  assertStringIncludes(src, "customerIosInterruptionLevelForEvent");
  assertEquals(src.includes("apsPayload['interruption-level'] = 'time-sensitive'"), false);
  assertStringIncludes(src, "'interruption-level': interruptionLevel");
  // Per-event channel rides on the FCM v1 android block; the retired legacy
  // server-key fallback (top-level android_channel_id) must not return.
  assertStringIncludes(src, "channel_id: channelId");
  assertEquals(src.includes("android_channel_id"), false);
  assertEquals(src.includes("fcm/send"), false);
  assertEquals(src.includes("FCM_SERVER_KEY"), false);
  assertEquals(src.includes("android: { notification: { channel_id: channelId"), false);
});

Deno.test("producers send after authoritative success; rematch does not cancel", async () => {
  const assign = await read("./rideAssignmentFinalize.ts");
  const accept = await read("../accept-offer/index.ts");
  const stop = await read("../stop-workflow/index.ts");
  const cancel = await read("../cancel-trip/index.ts");
  const driverCancel = await read("../stop-workflow/lib/driverTripCancel.ts");
  const rematch = await read("../driver-cancel-before-pickup/index.ts");
  const scheduledDispatch = await read("../scheduled-dispatch/index.ts");
  const helper = await read("./customerTripLifecycleNotify.ts");

  assertStringIncludes(assign, 'event: "driver_assigned"');
  assertStringIncludes(accept, '"driver_assigned"');
  assertStringIncludes(accept, "persistCustomerLifecycleNotifyIntent");
  assertStringIncludes(accept, "scheduleAcceptOfferBackground");
  assertStringIncludes(stop, 'kind: "driver_arrived"');
  assertStringIncludes(stop, 'kind: "trip_started"');
  assertStringIncludes(stop, 'kind: "trip_completed"');
  assertStringIncludes(stop, 'kind: "intermediate_stop_arrived"');
  assertStringIncludes(stop, 'kind: "next_leg_started"');
  assertEquals(stop.includes("notifyCustomerTripLifecycle"), false);
  assertStringIncludes(cancel, 'event: "trip_cancelled"');
  assertStringIncludes(driverCancel, 'event: "trip_cancelled"');
  assertEquals(rematch.includes('event: "trip_cancelled"'), false);
  assertStringIncludes(rematch, 'event: "driver_cancelled"');
  assertStringIncludes(helper, "expireTripWhenSearchExhaustedAndNotifyCustomer");
  assertStringIncludes(scheduledDispatch, "reclaimPendingCustomerLifecycleNotifies");
  const updateStopRetired = await read("../update-stop-status/index.ts");
  assertStringIncludes(updateStopRetired, "DEPRECATED_ENDPOINT");
  assertStringIncludes(updateStopRetired, "stop-workflow");
});
