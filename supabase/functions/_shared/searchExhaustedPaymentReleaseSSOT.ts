/**
 * #CUST-BOOK — Durable payment-release intent after search-exhausted expire.
 *
 * Persist release intent on payment_sessions.metadata (job stamp), then kick
 * disposeTerminalTripPayment asynchronously. Never report released without
 * provider confirmation (disposer GET-first). sweep-revolut-stale-holds remains
 * the recovery worker for crash / timeout / concurrent races.
 */
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import { disposeTerminalTripPayment } from "./terminalTripPaymentDisposition.ts";

export const SEARCH_EXHAUSTED_RELEASE_REASON = "search_expired" as const;

export const SEARCH_EXHAUSTED_STAMP_KEYS = {
  pending: "terminal_disposition_pending",
  pendingAt: "terminal_disposition_pending_at",
  enqueuedAt: "search_exhausted_release_enqueued_at",
  reason: "search_exhausted_release_reason",
  dispositionKey: "terminal_disposition_key",
  nullOrderFlag: "authorised_without_provider_order",
  nullOrderAt: "authorised_without_provider_order_at",
} as const;

export function buildSearchExhaustedDispositionKey(tripId: string): string {
  return `terminal-void:${tripId}:${SEARCH_EXHAUSTED_RELEASE_REASON}`;
}

/** Pure merge — idempotent if enqueue stamp already present. */
export function mergeSearchExhaustedReleaseStamp(
  priorMeta: Record<string, unknown> | null | undefined,
  args: {
    tripId: string;
    nowIso: string;
    hasProviderOrderId: boolean;
  },
): { metadata: Record<string, unknown>; alreadyStamped: boolean; nullOrder: boolean } {
  const prior = priorMeta && typeof priorMeta === "object" ? { ...priorMeta } : {};
  const alreadyStamped =
    typeof prior[SEARCH_EXHAUSTED_STAMP_KEYS.enqueuedAt] === "string"
    && String(prior[SEARCH_EXHAUSTED_STAMP_KEYS.enqueuedAt]).trim() !== "";

  if (!args.hasProviderOrderId) {
    return {
      alreadyStamped,
      nullOrder: true,
      metadata: {
        ...prior,
        [SEARCH_EXHAUSTED_STAMP_KEYS.nullOrderFlag]: true,
        [SEARCH_EXHAUSTED_STAMP_KEYS.nullOrderAt]:
          prior[SEARCH_EXHAUSTED_STAMP_KEYS.nullOrderAt] ?? args.nowIso,
        [SEARCH_EXHAUSTED_STAMP_KEYS.reason]: SEARCH_EXHAUSTED_RELEASE_REASON,
        [SEARCH_EXHAUSTED_STAMP_KEYS.dispositionKey]: buildSearchExhaustedDispositionKey(
          args.tripId,
        ),
      },
    };
  }

  if (alreadyStamped) {
    return { metadata: prior, alreadyStamped: true, nullOrder: false };
  }

  return {
    alreadyStamped: false,
    nullOrder: false,
    metadata: {
      ...prior,
      [SEARCH_EXHAUSTED_STAMP_KEYS.pending]: true,
      [SEARCH_EXHAUSTED_STAMP_KEYS.pendingAt]: args.nowIso,
      [SEARCH_EXHAUSTED_STAMP_KEYS.enqueuedAt]: args.nowIso,
      [SEARCH_EXHAUSTED_STAMP_KEYS.reason]: SEARCH_EXHAUSTED_RELEASE_REASON,
      [SEARCH_EXHAUSTED_STAMP_KEYS.dispositionKey]: buildSearchExhaustedDispositionKey(
        args.tripId,
      ),
    },
  };
}

export type StampSearchExhaustedReleaseResult = {
  stamped: boolean;
  alreadyStamped: boolean;
  nullOrder: boolean;
  sessionId: string | null;
  providerOrderId: string | null;
  skippedReason?: string;
};

/**
 * Durable job stamp on the trip's RIDE_BOOKING session after authoritative expire.
 * Does not call Revolut. Does not flip hold_release_state / provider_state.
 */
export async function stampSearchExhaustedReleaseIntent(
  supabase: SupabaseClient,
  args: { tripId: string; nowIso?: string },
): Promise<StampSearchExhaustedReleaseResult> {
  const tripId = args.tripId.trim();
  if (!tripId) {
    return {
      stamped: false,
      alreadyStamped: false,
      nullOrder: false,
      sessionId: null,
      providerOrderId: null,
      skippedReason: "missing_trip_id",
    };
  }
  const nowIso = args.nowIso ?? new Date().toISOString();

  const { data: session } = await supabase
    .from("payment_sessions")
    .select("id, provider_order_id, provider_state, hold_release_state, status, metadata")
    .eq("trip_id", tripId)
    .eq("purpose", "RIDE_BOOKING")
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (!session?.id) {
    return {
      stamped: false,
      alreadyStamped: false,
      nullOrder: false,
      sessionId: null,
      providerOrderId: null,
      skippedReason: "no_ride_booking_session",
    };
  }

  const hold = String(session.hold_release_state ?? "").toLowerCase();
  if (hold === "released") {
    return {
      stamped: false,
      alreadyStamped: true,
      nullOrder: false,
      sessionId: String(session.id),
      providerOrderId: session.provider_order_id
        ? String(session.provider_order_id)
        : null,
      skippedReason: "already_released",
    };
  }

  const orderId = String(session.provider_order_id ?? "").trim();
  const merged = mergeSearchExhaustedReleaseStamp(
    session.metadata as Record<string, unknown> | null,
    {
      tripId,
      nowIso,
      hasProviderOrderId: Boolean(orderId),
    },
  );

  const { error } = await supabase
    .from("payment_sessions")
    .update({
      metadata: merged.metadata,
      updated_at: nowIso,
    })
    .eq("id", session.id);

  if (error) {
    return {
      stamped: false,
      alreadyStamped: merged.alreadyStamped,
      nullOrder: merged.nullOrder,
      sessionId: String(session.id),
      providerOrderId: orderId || null,
      skippedReason: `stamp_failed:${error.message}`,
    };
  }

  return {
    stamped: true,
    alreadyStamped: merged.alreadyStamped,
    nullOrder: merged.nullOrder,
    sessionId: String(session.id),
    providerOrderId: orderId || null,
  };
}

/**
 * Kick disposer without awaiting for Customer notify. Safe under concurrent sweep:
 * disposer is GET-first + disposition_key idempotent.
 */
export function kickSearchExhaustedReleaseDispose(
  supabase: SupabaseClient,
  args: { tripId: string; hasProviderOrderId: boolean },
): void {
  if (!args.hasProviderOrderId) return;
  void disposeTerminalTripPayment(supabase, {
    tripId: args.tripId,
    reason: SEARCH_EXHAUSTED_RELEASE_REASON,
  }).catch((err: unknown) => {
    console.warn("[searchExhaustedRelease] dispose kick failed (sweep recovers)", {
      trip_id: args.tripId,
      error: err instanceof Error ? err.message : String(err),
    });
  });
}
