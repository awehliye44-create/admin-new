/**
 * Customer alert-sound contract — the ONE authoritative mapping from a push
 * `type` to an Admin Alert Sounds event key and its native delivery profile.
 *
 * Mirrors onecab-customer-native `src/features/alertSounds/alertEventRegistry.ts`
 * (channel ids, iOS filenames, categories). Admin → Alert Sounds → Customer App
 * Events is the single configuration source; this file only decides WHICH of the
 * nine Admin keys a notification belongs to and which native channel / local
 * filename the OS must use so the Admin WAV installed on the device plays in
 * background and killed state.
 *
 * Rules:
 * - No Customer sender may emit `sound: "default"` or omit `channel_id`.
 * - iOS `aps.sound` is always a LOCAL filename (never a URL). The Customer app
 *   installs the Admin WAV into Library/Sounds under that exact filename.
 * - Android `channel_id` is per Admin key; the Customer app recreates the
 *   channel with the Admin WAV (versioned) — `sound` here is the bundled
 *   res/raw fallback used only until the channel exists.
 * - Unknown non-VoIP types resolve to `general_notification` (never silent,
 *   never OS default).
 * - VoIP incoming-call pushes are a separate workflow and are NOT routed here.
 */

export const CUSTOMER_ALERT_SOUND_KEYS = [
  "driver_assigned",
  "driver_arrived",
  "trip_started",
  "trip_completed",
  "trip_cancelled",
  "message_received",
  "payment_status",
  "general_notification",
  "campaign_heads_up",
] as const;

export type CustomerAlertSoundKey = (typeof CUSTOMER_ALERT_SOUND_KEYS)[number];

export type CustomerIosInterruptionLevel = "active" | "time-sensitive";

export type CustomerAlertSoundProfile = {
  soundKey: CustomerAlertSoundKey;
  androidChannelId: string;
  /** Bundled res/raw resource (no extension) — channel bootstrap fallback only. */
  androidRawSound: string;
  /** Local iOS filename (app bundle or Library/Sounds Admin copy). */
  iosSoundFile: string;
  iosCategory: string;
  iosInterruptionLevel: CustomerIosInterruptionLevel;
};

export const CUSTOMER_CAMPAIGN_ANDROID_CHANNEL_ID = "promotions";
export const CUSTOMER_CAMPAIGN_IOS_CATEGORY = "campaign_heads_up";

export const CUSTOMER_ALERT_SOUND_REGISTRY: Record<
  CustomerAlertSoundKey,
  Omit<CustomerAlertSoundProfile, "soundKey">
> = {
  driver_assigned: {
    androidChannelId: "onecab_driver_assigned_v1",
    androidRawSound: "driver_assigned",
    iosSoundFile: "driver_assigned.wav",
    iosCategory: "ONECAB_DRIVER_ASSIGNED",
    iosInterruptionLevel: "active",
  },
  driver_arrived: {
    androidChannelId: "onecab_driver_arrived_v1",
    androidRawSound: "driver_arrived",
    iosSoundFile: "driver_arrived.wav",
    iosCategory: "ONECAB_DRIVER_ARRIVED",
    iosInterruptionLevel: "time-sensitive",
  },
  trip_started: {
    androidChannelId: "onecab_trip_started_v1",
    androidRawSound: "trip_started",
    iosSoundFile: "trip_started.wav",
    iosCategory: "ONECAB_TRIP_STARTED",
    iosInterruptionLevel: "time-sensitive",
  },
  trip_completed: {
    androidChannelId: "onecab_trip_completed_v1",
    androidRawSound: "trip_completed",
    iosSoundFile: "trip_completed.wav",
    iosCategory: "ONECAB_TRIP_COMPLETED",
    iosInterruptionLevel: "active",
  },
  trip_cancelled: {
    androidChannelId: "onecab_trip_cancelled_v1",
    androidRawSound: "trip_cancelled",
    iosSoundFile: "trip_cancelled.wav",
    iosCategory: "ONECAB_TRIP_CANCELLED",
    iosInterruptionLevel: "time-sensitive",
  },
  message_received: {
    androidChannelId: "onecab_customer_messages_v1",
    androidRawSound: "message_received",
    iosSoundFile: "message_received.wav",
    iosCategory: "ONECAB_MESSAGE_RECEIVED",
    iosInterruptionLevel: "active",
  },
  payment_status: {
    // Independent channel so Admin can give payment alerts their own WAV.
    androidChannelId: "onecab_payment_status_v1",
    androidRawSound: "general_notification",
    iosSoundFile: "payment_status.wav",
    iosCategory: "ONECAB_PAYMENT_STATUS",
    iosInterruptionLevel: "time-sensitive",
  },
  general_notification: {
    androidChannelId: "onecab_customer_general_v1",
    androidRawSound: "general_notification",
    iosSoundFile: "general_notification.wav",
    iosCategory: "ONECAB_GENERAL_NOTIFICATION",
    iosInterruptionLevel: "active",
  },
  campaign_heads_up: {
    // Literal ids (not the consts) so cross-repo parity locks can grep them.
    androidChannelId: "promotions",
    androidRawSound: "general_notification",
    iosSoundFile: "campaign_heads_up.wav",
    iosCategory: "campaign_heads_up",
    iosInterruptionLevel: "active",
  },
};

/**
 * Every Customer push `type` emitted by any Edge producer → Admin sound key.
 * Keep in sync with onecab-customer-native `PUSH_ALIASES`.
 */
export const CUSTOMER_PUSH_TYPE_TO_SOUND_KEY: Record<string, CustomerAlertSoundKey> = {
  // driver_assigned
  driver_assigned: "driver_assigned",
  DRIVER_ASSIGNED: "driver_assigned",
  trip_accepted: "driver_assigned",
  new_driver_assigned: "driver_assigned",
  stacked_driver_assigned: "driver_assigned",
  driver_approaching: "driver_assigned",
  // driver_arrived
  driver_arrived: "driver_arrived",
  DRIVER_ARRIVED: "driver_arrived",
  waiting_started: "driver_arrived",
  // trip_started
  trip_started: "trip_started",
  TRIP_STARTED: "trip_started",
  // trip_completed
  trip_completed: "trip_completed",
  TRIP_COMPLETED: "trip_completed",
  rating_request: "trip_completed",
  // trip_cancelled
  trip_cancelled: "trip_cancelled",
  TRIP_CANCELLED: "trip_cancelled",
  no_show: "trip_cancelled",
  NO_SHOW: "trip_cancelled",
  // message_received
  message_received: "message_received",
  MESSAGE_RECEIVED: "message_received",
  customer_new_message: "message_received",
  // payment_status
  payment_status: "payment_status",
  PAYMENT_STATUS: "payment_status",
  payment_success: "payment_status",
  payment_failed: "payment_status",
  payment_action_required: "payment_status",
  PAYMENT_ACTION_REQUIRED: "payment_status",
  fare_updated: "payment_status",
  refund_issued: "payment_status",
  // general_notification
  general_notification: "general_notification",
  GENERAL_NOTIFICATION: "general_notification",
  intermediate_stop_arrived: "general_notification",
  INTERMEDIATE_STOP_ARRIVED: "general_notification",
  next_leg_started: "general_notification",
  NEXT_LEG_STARTED: "general_notification",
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
  no_driver_risk: "general_notification",
  customer_new_fare_offer: "general_notification",
  CUSTOMER_NEW_FARE_OFFER: "general_notification",
  new_fare_offer: "general_notification",
  driver_accepted_counter: "general_notification",
  finding_another_driver_updated_fare: "general_notification",
  negotiation_offer_expired: "general_notification",
  driver_cancelled: "general_notification",
  driver_tip_thanks: "general_notification",
  search_exhausted: "general_notification",
  support_chat: "general_notification",
  trip_message: "general_notification",
  // campaign
  campaign_heads_up: "campaign_heads_up",
};

/** Per-type iOS interruption level when it differs from the key default. */
const CUSTOMER_PUSH_TYPE_INTERRUPTION_OVERRIDE: Record<string, CustomerIosInterruptionLevel> = {
  driver_approaching: "time-sensitive",
  scheduled_reminder_15m: "time-sensitive",
  SCHEDULED_NO_DRIVER_5MIN: "time-sensitive",
  SCHEDULED_NO_DRIVER_15MIN: "time-sensitive",
  NO_DRIVER_RISK: "time-sensitive",
  no_driver_risk: "time-sensitive",
  intermediate_stop_arrived: "active",
  next_leg_started: "active",
  scheduled_booking_confirmed: "active",
  SCHEDULED_BOOKING_CONFIRMED: "active",
};

export function isCustomerAlertSoundKey(value: string): value is CustomerAlertSoundKey {
  return (CUSTOMER_ALERT_SOUND_KEYS as readonly string[]).includes(value);
}

/**
 * Resolve any Customer push type to an Admin sound key.
 * Unknown types fall back to `general_notification` — never silent / OS default.
 */
export function resolveCustomerAlertSoundKey(
  type: string | null | undefined,
): CustomerAlertSoundKey {
  const raw = (type ?? "").trim();
  if (!raw) return "general_notification";
  const mapped = CUSTOMER_PUSH_TYPE_TO_SOUND_KEY[raw] ??
    CUSTOMER_PUSH_TYPE_TO_SOUND_KEY[raw.toLowerCase()];
  if (mapped) return mapped;
  if (isCustomerAlertSoundKey(raw)) return raw;
  return "general_notification";
}

/** Full native delivery profile for a push type. */
export function customerAlertSoundProfile(
  type: string | null | undefined,
): CustomerAlertSoundProfile {
  const soundKey = resolveCustomerAlertSoundKey(type);
  const base = CUSTOMER_ALERT_SOUND_REGISTRY[soundKey];
  const raw = (type ?? "").trim();
  const override = CUSTOMER_PUSH_TYPE_INTERRUPTION_OVERRIDE[raw] ??
    CUSTOMER_PUSH_TYPE_INTERRUPTION_OVERRIDE[raw.toLowerCase()];
  return {
    soundKey,
    ...base,
    iosInterruptionLevel: override ?? base.iosInterruptionLevel,
  };
}

/**
 * Data fields every Customer push carries so the app can resolve the same key
 * (foreground playOnce) and the OS channel / APNs filename (background).
 */
export function customerAlertSoundDataFields(
  type: string | null | undefined,
): Record<string, string> {
  const p = customerAlertSoundProfile(type);
  return {
    sound_key: p.soundKey,
    channelId: p.androidChannelId,
    channel_id: p.androidChannelId,
    androidSound: p.androidRawSound,
    iosSound: p.iosSoundFile,
    iosCategory: p.iosCategory,
    iosInterruptionLevel: p.iosInterruptionLevel,
  };
}
