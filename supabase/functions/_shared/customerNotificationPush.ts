/**
 * send-customer-notification message shape on FCM HTTP v1.
 *
 * Admin Alert Sounds is authoritative: every message resolves its `type` through
 * `customerAlertSoundContract` to an Admin sound key and carries that key's
 * Android channel + bundled fallback raw, and the iOS local filename + category.
 * Never the OS default sound, never a channel-less Android message (that routed to
 * the FCM default channel and played the driver-assigned tone for refunds /
 * scheduled bookings — Customer alert sound audit 2026-12-06).
 *
 * Unknown / omitted `type` → `general_notification`.
 */

import {
  customerAlertSoundDataFields,
  customerAlertSoundProfile,
} from "./customerAlertSoundContract.ts";

const RAW_APNS_DEVICE_TOKEN = /^[a-fA-F0-9]{64}$/;

/** A raw APNs device token is not an FCM registration token — FCM v1 rejects it. */
export function isRawApnsDeviceToken(token: string): boolean {
  return RAW_APNS_DEVICE_TOKEN.test(token.trim());
}

export function buildCustomerNotificationFcmMessage(input: {
  token: string;
  platform: string | null | undefined;
  title: string;
  body: string;
  type?: string | null;
  data?: Record<string, unknown> | null;
}): Record<string, unknown> {
  const type = (input.type ?? "").trim() || "general_notification";
  const data: Record<string, string> = { type };
  for (const [key, value] of Object.entries(input.data ?? {})) {
    if (value === undefined || value === null) continue;
    data[key] = typeof value === "string" ? value : String(value);
  }
  // Caller data may override `type` (legacy spread semantics) — resolve the sound
  // from the FINAL type so channel / filename always match what the app sees.
  const effectiveType = data.type || type;
  const profile = customerAlertSoundProfile(effectiveType);
  Object.assign(data, customerAlertSoundDataFields(effectiveType));

  const message: Record<string, unknown> = {
    token: input.token,
    notification: { title: input.title, body: input.body },
    data,
  };

  if (input.platform === "ios") {
    message.apns = {
      headers: { "apns-priority": "10", "apns-push-type": "alert" },
      payload: {
        aps: {
          sound: profile.iosSoundFile,
          category: profile.iosCategory,
          "interruption-level": profile.iosInterruptionLevel,
          "content-available": 1,
        },
      },
    };
  } else {
    message.android = {
      priority: "HIGH",
      notification: {
        channel_id: profile.androidChannelId,
        sound: profile.androidRawSound,
      },
    };
  }

  return message;
}
