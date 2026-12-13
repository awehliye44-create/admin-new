/**
 * Customer alert-sound contract lock.
 *
 * ONE authoritative push-type → Admin Alert Sounds key mapping for every
 * Customer heads-up (Admin Alert Sounds → Customer App Events is the config
 * source). Every sender must route through it; nothing may emit OS "default".
 *
 * Run: deno test --allow-read supabase/tests/_shared/customerAlertSoundContractLock.test.ts
 *
 * If this fails, fix the code — never delete or soften the lock.
 */
import {
  assert,
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  CUSTOMER_ALERT_SOUND_KEYS,
  CUSTOMER_ALERT_SOUND_REGISTRY,
  CUSTOMER_PUSH_TYPE_TO_SOUND_KEY,
  customerAlertSoundDataFields,
  customerAlertSoundProfile,
  resolveCustomerAlertSoundKey,
} from "../../functions/_shared/customerAlertSoundContract.ts";

const FUNCTIONS_ROOT = new URL("../../functions/", import.meta.url);
const read = (rel: string) => Deno.readTextFile(new URL(rel, FUNCTIONS_ROOT));

Deno.test("nine Admin Customer keys incl. independent payment_status + campaign_heads_up", () => {
  assertEquals([...CUSTOMER_ALERT_SOUND_KEYS].sort(), [
    "campaign_heads_up",
    "driver_arrived",
    "driver_assigned",
    "general_notification",
    "message_received",
    "payment_status",
    "trip_cancelled",
    "trip_completed",
    "trip_started",
  ]);
  // Independent native delivery so Admin can assign distinct WAVs.
  assertEquals(CUSTOMER_ALERT_SOUND_REGISTRY.payment_status.androidChannelId, "onecab_payment_status_v1");
  assertEquals(CUSTOMER_ALERT_SOUND_REGISTRY.payment_status.iosSoundFile, "payment_status.wav");
  assertEquals(CUSTOMER_ALERT_SOUND_REGISTRY.campaign_heads_up.androidChannelId, "promotions");
  assertEquals(CUSTOMER_ALERT_SOUND_REGISTRY.campaign_heads_up.iosSoundFile, "campaign_heads_up.wav");
  assertEquals(CUSTOMER_ALERT_SOUND_REGISTRY.campaign_heads_up.iosCategory, "campaign_heads_up");
  // Distinct channel per key (Android 8+ channel sound is immutable).
  const channels = Object.values(CUSTOMER_ALERT_SOUND_REGISTRY).map((p) => p.androidChannelId);
  assertEquals(new Set(channels).size, channels.length);
  const iosFiles = Object.values(CUSTOMER_ALERT_SOUND_REGISTRY).map((p) => p.iosSoundFile);
  assertEquals(new Set(iosFiles).size, iosFiles.length);
  for (const p of Object.values(CUSTOMER_ALERT_SOUND_REGISTRY)) {
    assert(/^[a-z_]+\.wav$/.test(p.iosSoundFile), p.iosSoundFile);
    assert(p.iosSoundFile !== "default");
    assert(p.androidRawSound !== "default");
  }
});

Deno.test("every Customer push type emitted by Edge producers resolves to a configured key", () => {
  const expectations: Record<string, string> = {
    driver_assigned: "driver_assigned",
    trip_accepted: "driver_assigned",
    stacked_driver_assigned: "driver_assigned",
    driver_approaching: "driver_assigned",
    driver_arrived: "driver_arrived",
    waiting_started: "driver_arrived",
    trip_started: "trip_started",
    trip_completed: "trip_completed",
    rating_request: "trip_completed",
    trip_cancelled: "trip_cancelled",
    no_show: "trip_cancelled",
    message_received: "message_received",
    customer_new_message: "message_received",
    payment_success: "payment_status",
    payment_failed: "payment_status",
    payment_action_required: "payment_status",
    fare_updated: "payment_status",
    refund_issued: "payment_status",
    intermediate_stop_arrived: "general_notification",
    next_leg_started: "general_notification",
    traffic_delay: "general_notification",
    route_changed: "general_notification",
    safety_reminder: "general_notification",
    high_demand: "general_notification",
    lost_item_followup: "general_notification",
    lost_property_update: "general_notification",
    scheduled_booking_confirmed: "general_notification",
    SCHEDULED_BOOKING_CONFIRMED: "general_notification",
    scheduled_reminder_15m: "general_notification",
    SCHEDULED_NO_DRIVER_5MIN: "general_notification",
    SCHEDULED_NO_DRIVER_15MIN: "general_notification",
    NO_DRIVER_RISK: "general_notification",
    customer_new_fare_offer: "general_notification",
    driver_accepted_counter: "general_notification",
    finding_another_driver_updated_fare: "general_notification",
    negotiation_offer_expired: "general_notification",
    driver_cancelled: "general_notification",
    driver_tip_thanks: "general_notification",
    search_exhausted: "general_notification",
    trip_message: "general_notification",
    campaign_heads_up: "campaign_heads_up",
  };
  for (const [type, key] of Object.entries(expectations)) {
    assertEquals(resolveCustomerAlertSoundKey(type), key, type);
    assert(type in CUSTOMER_PUSH_TYPE_TO_SOUND_KEY, `alias missing: ${type}`);
  }
  // Unknown / blank → general_notification (never silent, never OS default).
  assertEquals(resolveCustomerAlertSoundKey("totally_unknown"), "general_notification");
  assertEquals(resolveCustomerAlertSoundKey(""), "general_notification");
  assertEquals(resolveCustomerAlertSoundKey(null), "general_notification");
  // Case-insensitive aliases.
  assertEquals(resolveCustomerAlertSoundKey("Driver_Arrived"), "driver_arrived");
  // VoIP is a separate workflow — must NOT be in this contract.
  assertEquals("incoming_call" in CUSTOMER_PUSH_TYPE_TO_SOUND_KEY, false);
  assertEquals("call_ended" in CUSTOMER_PUSH_TYPE_TO_SOUND_KEY, false);
});

Deno.test("profile + data fields give the app the same key the OS uses", () => {
  const p = customerAlertSoundProfile("payment_failed");
  assertEquals(p.soundKey, "payment_status");
  assertEquals(p.iosInterruptionLevel, "time-sensitive");
  assertEquals(customerAlertSoundProfile("driver_assigned").iosInterruptionLevel, "active");
  assertEquals(customerAlertSoundProfile("driver_approaching").iosInterruptionLevel, "time-sensitive");
  assertEquals(customerAlertSoundProfile("scheduled_reminder_15m").iosCategory, "ONECAB_GENERAL_NOTIFICATION");
  const fields = customerAlertSoundDataFields("campaign_heads_up");
  assertEquals(fields, {
    sound_key: "campaign_heads_up",
    channelId: "promotions",
    channel_id: "promotions",
    androidSound: "general_notification",
    iosSound: "campaign_heads_up.wav",
    iosCategory: "campaign_heads_up",
    iosInterruptionLevel: "active",
  });
});

Deno.test("senders route through the contract; divergent per-file tables are gone", async () => {
  const lifecycle = await read("_shared/customerTripLifecycleNotify.ts");
  assertStringIncludes(lifecycle, 'from "./customerAlertSoundContract.ts"');
  for (const dead of [
    "CUSTOMER_ANDROID_CHANNEL_BY_EVENT",
    "CUSTOMER_ANDROID_SOUND_BY_EVENT",
    "CUSTOMER_IOS_SOUND_BY_EVENT",
    "CUSTOMER_IOS_CATEGORY_BY_EVENT",
    "CUSTOMER_IOS_INTERRUPTION_LEVEL_BY_EVENT",
    '"ONECAB_GENERAL"',
  ]) {
    assertEquals(lifecycle.includes(dead), false, dead);
  }

  const push = await read("_shared/customerNotificationPush.ts");
  assertStringIncludes(push, "customerAlertSoundProfile(");
  assertStringIncludes(push, "customerAlertSoundDataFields(");
  assertEquals(push.includes('"default"'), false);

  const trip = await read("send-trip-notification/index.ts");
  assertEquals(trip.includes("TRIP_EVENT_SOUND_MAP"), false);
  assertEquals(trip.includes("alert_sound_url"), false);
  assertStringIncludes(trip, "customerAlertSoundKeyForEvent(event)");
  const resolver = await read("send-trip-notification/lib/alertSoundResolver.ts");
  assertEquals(resolver.includes("TRIP_EVENT_SOUND_MAP"), false);

  const campaign = await read("send-campaign-heads-up/index.ts");
  assertStringIncludes(campaign, 'from "../_shared/customerAlertSoundContract.ts"');
  assertStringIncludes(campaign, "customerAlertSoundProfile(CAMPAIGN_PUSH_TYPE)");
  // Customer campaign still owns Admin campaign_heads_up filenames via customerProfile.
  // Driver branch uses driverAlertSoundProfile (Universal) — covered by driverAlertSoundContractLock.
  assertStringIncludes(campaign, "customerProfile.iosSoundFile");
  assertStringIncludes(campaign, "customerProfile.androidRawSound");
  assertEquals(campaign.includes('sound: "default"'), false);
});
