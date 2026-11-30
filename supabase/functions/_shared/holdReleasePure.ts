/** Pure hold-release helpers — no provider I/O. */

export const FORCE_SESSION_RELEASE_REASONS = new Set([
  "create_trip_failed_to_start",
  "booking_failed_no_trip",
  "edge_boot_failure",
  "customer_cancelled_authorised_hold",
]);

/** Trip-less AUTHORISED holds older than this are swept (Try Again window). */
export const TRIPLESS_AUTHORISED_HOLD_SWEEP_MIN_AGE_MS = 3 * 60 * 1000;

export function shouldForceAuthorisedSessionRelease(reason: string): boolean {
  return FORCE_SESSION_RELEASE_REASONS.has(String(reason ?? "").trim());
}

/**
 * Google Pay sheet recovery thought the order was still unpaid.
 * Not a customer cancellation and not a trip-create failure.
 * An authorisation that appears before cancel must be kept.
 */
export const GOOGLE_PAY_UNPAID_SHEET_RELEASE_REASON = "google_pay_sheet_unpaid_timeout";

/**
 * Uncertain abandon must not void a provider-confirmed authorisation or an
 * issuer challenge. Explicit force-release reasons still may.
 */
export function freshAuthorisationBlocksUncertainAbandon(args: {
  protectFreshAuthorisation: boolean;
  providerState: string;
  authorisedTotalPence: number;
}): boolean {
  if (!args.protectFreshAuthorisation) return false;
  const state = String(args.providerState ?? "").trim().toUpperCase();
  if (state === "AUTHORISED" || state === "AUTHORIZED") return true;
  if (state.includes("AUTHENTICATION")) return true;
  if (Math.round(Number(args.authorisedTotalPence) || 0) > 0) return true;
  return false;
}

export function sessionAgeMs(session: Record<string, unknown> | null | undefined): number {
  if (!session) return Number.POSITIVE_INFINITY;
  const raw = session.authorised_at ?? session.created_at;
  const t = Date.parse(String(raw ?? ""));
  return Number.isFinite(t) ? Math.max(0, Date.now() - t) : Number.POSITIVE_INFINITY;
}
