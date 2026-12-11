/**
 * CN3 — Scheduled booking 15-minute reminder eligibility (pure).
 */

const OBSOLETE_STATUS = new Set([
  "completed",
  "cancelled",
  "canceled",
  "customer_cancelled",
  "expired",
  "expired_no_driver",
  "no_show",
  "failed",
  "discarded",
  "admin_cancelled",
  "driver_cancelled",
  "en_route_to_pickup",
  "en_route",
  "arrived_at_pickup",
  "arrived",
  "in_progress",
]);

const OBSOLETE_SCHED = new Set([
  "cancelled",
  "expired",
  "no_driver_found",
  "converted_to_instant",
  "driver_en_route",
]);

/** Inclusive window around T−15 so a once-per-minute cron fires once. */
export const CN3_REMINDER_WINDOW_MIN_MS = 14 * 60_000;
export const CN3_REMINDER_WINDOW_MAX_MS = 16 * 60_000;

export type ScheduledReminderEligibilityInput = {
  status: string | null | undefined;
  scheduledStatus?: string | null | undefined;
  scheduledAt: string | null | undefined;
  isScheduled?: boolean | null;
  nowMs?: number;
};

export type ScheduledReminderEligibilityResult =
  | { eligible: true; minutesToPickup: number }
  | { eligible: false; reason: string };

export function decideScheduledReminder15mEligibility(
  input: ScheduledReminderEligibilityInput,
): ScheduledReminderEligibilityResult {
  const nowMs = input.nowMs ?? Date.now();
  const status = String(input.status ?? "").trim().toLowerCase();
  const sched = String(input.scheduledStatus ?? "").trim().toLowerCase();

  if (OBSOLETE_STATUS.has(status)) {
    return { eligible: false, reason: "obsolete_status" };
  }
  if (OBSOLETE_SCHED.has(sched)) {
    return { eligible: false, reason: "obsolete_scheduled_status" };
  }

  const scheduledMs = Date.parse(String(input.scheduledAt ?? ""));
  if (!Number.isFinite(scheduledMs)) {
    return { eligible: false, reason: "missing_scheduled_at" };
  }
  const delta = scheduledMs - nowMs;
  if (delta < CN3_REMINDER_WINDOW_MIN_MS || delta > CN3_REMINDER_WINDOW_MAX_MS) {
    return { eligible: false, reason: "outside_window" };
  }

  return {
    eligible: true,
    minutesToPickup: Math.round(delta / 60_000),
  };
}
