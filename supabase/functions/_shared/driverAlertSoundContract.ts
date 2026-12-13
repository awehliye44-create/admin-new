/**
 * Driver alert-sound contract — authoritative Edge routing for Admin Alert Sounds.
 *
 * Admin configurable rows (permanent):
 * - `new_ride_offer` — New Ride Offer / stacked / scheduled activation NRO
 * - `message_received` — Universal Notification (every other audible heads-up)
 *
 * Rules:
 * - No Driver sender may emit OS `sound: "default"` for an audible alert when a
 *   valid Admin assignment key exists.
 * - iOS `aps.sound` is a LOCAL filename (Library/Sounds or bundle).
 * - Android `channel_id` must match a channel the Driver app installs with the
 *   Admin WAV (versioned). `sound` is the bundled/raw bootstrap name until the
 *   Admin channel recreate applies.
 * - Silent / data-only envelopes stay silent (no alert sound).
 * - VoIP incoming-call is out of scope (separate channel lock).
 * - Fallback to bundled Universal filename is allowed only when explicitly
 *   marked; callers must record `sound_fallback_reason` in data.
 */

export const DRIVER_ADMIN_SOUND_KEYS = [
  "new_ride_offer",
  "message_received",
] as const;

export type DriverAdminSoundKey = (typeof DRIVER_ADMIN_SOUND_KEYS)[number];

export const DRIVER_UNIVERSAL_NOTIFICATION_ADMIN_KEY =
  "message_received" as const satisfies DriverAdminSoundKey;

export const DRIVER_NRO_ADMIN_KEY =
  "new_ride_offer" as const satisfies DriverAdminSoundKey;

export type DriverIosInterruptionLevel = "active" | "time-sensitive";

export type DriverAlertSoundKind = "nro" | "universal" | "silent";

export type DriverAlertSoundProfile = {
  kind: DriverAlertSoundKind;
  /** Admin assignment key (new_ride_offer | message_received) or null when silent. */
  adminSoundKey: DriverAdminSoundKey | null;
  androidChannelId: string | null;
  androidRawSound: string | null;
  iosSoundFile: string | null;
  iosCategory: string | null;
  iosInterruptionLevel: DriverIosInterruptionLevel | null;
  /** Present when a safe bundled fallback is used instead of a verified Admin file. */
  soundFallbackReason: string | null;
};

const NRO_PROFILE: Omit<DriverAlertSoundProfile, "kind" | "adminSoundKey" | "soundFallbackReason"> = {
  androidChannelId: "onecab_new_ride_offers_v4",
  androidRawSound: "onecab_new_ride_offer",
  iosSoundFile: "onecab_new_ride_offer.wav",
  iosCategory: "ONECAB_NEW_RIDE_OFFER",
  iosInterruptionLevel: "time-sensitive",
};

/** Default Universal delivery surface (messages channel + Universal filename). */
const UNIVERSAL_DEFAULT: Omit<
  DriverAlertSoundProfile,
  "kind" | "adminSoundKey" | "soundFallbackReason"
> = {
  androidChannelId: "onecab_driver_messages_v1",
  androidRawSound: "message_received",
  iosSoundFile: "message_received.wav",
  iosCategory: "ONECAB_MESSAGE_RECEIVED",
  iosInterruptionLevel: "active",
};

const UNIVERSAL_CANCEL: typeof UNIVERSAL_DEFAULT = {
  androidChannelId: "onecab_driver_trip_updates_v1",
  // Channel receives Admin Universal WAV via client alias install; filename
  // stays trip_cancelled.wav for older binaries that already look for it.
  androidRawSound: "trip_cancelled",
  iosSoundFile: "trip_cancelled.wav",
  iosCategory: "ONECAB_TRIP_CANCELLED",
  iosInterruptionLevel: "time-sensitive",
};

const UNIVERSAL_TIP: typeof UNIVERSAL_DEFAULT = {
  androidChannelId: "onecab_driver_tips_v1",
  androidRawSound: "message_received",
  iosSoundFile: "message_received.wav",
  iosCategory: "ONECAB_DRIVER_TIP",
  iosInterruptionLevel: "time-sensitive",
};

const UNIVERSAL_CAMPAIGN: typeof UNIVERSAL_DEFAULT = {
  androidChannelId: "promotions",
  androidRawSound: "message_received",
  iosSoundFile: "message_received.wav",
  iosCategory: "campaign_heads_up",
  iosInterruptionLevel: "active",
};

const UNIVERSAL_ACTIVE_TRIP: typeof UNIVERSAL_DEFAULT = {
  androidChannelId: "onecab_driver_messages_v1",
  androidRawSound: "message_received",
  iosSoundFile: "message_received.wav",
  iosCategory: "ONECAB_MESSAGE_RECEIVED",
  iosInterruptionLevel: "time-sensitive",
};

export type DriverPushRoutingInput = {
  /** Top-level send-driver-notification / campaign type. */
  type: string | null | undefined;
  /** Nested data.event / event_type / type aliases. */
  event?: string | null | undefined;
  event_type?: string | null | undefined;
  data_type?: string | null | undefined;
  /** Cancel-flavored RIDE_STOP only. */
  isCancelRideStop?: boolean;
  /** Explicit silent / data-only. */
  silent?: boolean;
};

const NRO_TYPES = new Set([
  "RIDE_OFFER",
  "NEW_RIDE_OFFER",
  "new_ride_offer",
  "STACKED_RIDE_OFFER",
  "stacked_ride_offer",
]);

const SILENT_TYPES = new Set([
  "SCHEDULED_JIT_LOCATION_READINESS",
  "scheduled_jit_location_readiness",
]);

const CANCEL_EVENTS = new Set([
  "trip_cancelled",
  "TRIP_CANCELLED",
  "RIDE_STOP_CANCEL",
]);

/**
 * Resolve any Driver push envelope to NRO / Universal / silent.
 * Unknown audible types → Universal (never OS default).
 */
export function resolveDriverAlertSoundKind(
  input: DriverPushRoutingInput,
): DriverAlertSoundKind {
  if (input.silent === true) return "silent";
  const type = (input.type ?? "").trim();
  const event = (input.event ?? input.event_type ?? input.data_type ?? "").trim();

  if (SILENT_TYPES.has(type) || SILENT_TYPES.has(event)) return "silent";

  // Non-cancel RIDE_STOP is silent data-only (offer expire).
  if (type === "RIDE_STOP" && !input.isCancelRideStop) return "silent";

  if (NRO_TYPES.has(type) || NRO_TYPES.has(event)) return "nro";
  if (input.isCancelRideStop || CANCEL_EVENTS.has(event) || CANCEL_EVENTS.has(type)) {
    return "universal";
  }
  // Everything else audible → Universal.
  if (type || event) return "universal";
  return "universal";
}

function universalSurfaceFor(
  input: DriverPushRoutingInput,
): Omit<DriverAlertSoundProfile, "kind" | "adminSoundKey" | "soundFallbackReason"> {
  const type = (input.type ?? "").trim();
  const event = (input.event ?? input.event_type ?? input.data_type ?? "").trim();
  if (input.isCancelRideStop || CANCEL_EVENTS.has(event) || CANCEL_EVENTS.has(type)) {
    return UNIVERSAL_CANCEL;
  }
  if (type === "DRIVER_TIP_RECEIVED" || event === "driver_tip_received") {
    return UNIVERSAL_TIP;
  }
  if (type === "campaign_heads_up" || event === "campaign_heads_up") {
    return UNIVERSAL_CAMPAIGN;
  }
  if (
    type === "TRIP_UPDATE" ||
    type === "NEGOTIATION_UPDATE" ||
    event === "trip_modified" ||
    event.startsWith("customer_") ||
    event.startsWith("negotiation_")
  ) {
    return UNIVERSAL_ACTIVE_TRIP;
  }
  return UNIVERSAL_DEFAULT;
}

/**
 * Full native delivery profile for a Driver push.
 * Never returns OS `default` for audible alerts.
 */
export function driverAlertSoundProfile(
  input: DriverPushRoutingInput,
): DriverAlertSoundProfile {
  const kind = resolveDriverAlertSoundKind(input);
  if (kind === "silent") {
    return {
      kind: "silent",
      adminSoundKey: null,
      androidChannelId: null,
      androidRawSound: null,
      iosSoundFile: null,
      iosCategory: null,
      iosInterruptionLevel: null,
      soundFallbackReason: null,
    };
  }
  if (kind === "nro") {
    return {
      kind: "nro",
      adminSoundKey: DRIVER_NRO_ADMIN_KEY,
      ...NRO_PROFILE,
      soundFallbackReason: null,
    };
  }
  return {
    kind: "universal",
    adminSoundKey: DRIVER_UNIVERSAL_NOTIFICATION_ADMIN_KEY,
    ...universalSurfaceFor(input),
    // Bundled/raw name until device Admin install confirms — never OS default.
    soundFallbackReason: "bundled_or_admin_pending_device_install",
  };
}

/** Data fields every audible Driver push should carry. */
export function driverAlertSoundDataFields(
  input: DriverPushRoutingInput,
): Record<string, string> {
  const p = driverAlertSoundProfile(input);
  if (p.kind === "silent" || !p.adminSoundKey) {
    return { sound_kind: "silent" };
  }
  const out: Record<string, string> = {
    sound_key: p.adminSoundKey,
    sound_kind: p.kind,
    channelId: p.androidChannelId ?? "",
    channel_id: p.androidChannelId ?? "",
    androidSound: p.androidRawSound ?? "",
    iosSound: p.iosSoundFile ?? "",
    iosCategory: p.iosCategory ?? "",
    iosInterruptionLevel: p.iosInterruptionLevel ?? "",
  };
  if (p.soundFallbackReason) {
    out.sound_fallback_reason = p.soundFallbackReason;
  }
  return out;
}

export function isDriverAdminSoundKey(value: string): value is DriverAdminSoundKey {
  return (DRIVER_ADMIN_SOUND_KEYS as readonly string[]).includes(value);
}
