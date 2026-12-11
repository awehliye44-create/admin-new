/**
 * #GUARD-ONBOARDING-SESSION-REVOKE — current Auth session only.
 *
 * Blocked onboarding must never call admin.signOut(..., "global") for a shared
 * auth.users identity (Customer + Driver). Revoke the presenting JWT session
 * with scope "local" only. Missing session_id / bearer → fail closed (no revoke).
 */

export type OnboardingSessionRevokeDecision =
  | {
      action: "revoke_local";
      accessToken: string;
      sessionId: string;
      adminSignOutScope: "local";
    }
  | {
      action: "fail_closed";
      reason: "missing_access_token" | "missing_session_id";
    };

/** Strip Bearer prefix from Authorization header. */
export function extractBearerAccessToken(
  authHeader: string | null | undefined,
): string | null {
  if (!authHeader || typeof authHeader !== "string") return null;
  const trimmed = authHeader.trim();
  if (!trimmed) return null;
  const match = /^Bearer\s+(.+)$/i.exec(trimmed);
  const token = (match?.[1] ?? trimmed).trim();
  return token.length > 0 ? token : null;
}

/**
 * Decide how to revoke on an onboarding block.
 * Never returns a global revoke path.
 */
export function decideOnboardingSessionRevoke(input: {
  accessToken: string | null;
  sessionId: string | null;
}): OnboardingSessionRevokeDecision {
  const token = typeof input.accessToken === "string" ? input.accessToken.trim() : "";
  if (!token) {
    return { action: "fail_closed", reason: "missing_access_token" };
  }
  const sessionId =
    typeof input.sessionId === "string" ? input.sessionId.trim() : "";
  if (!sessionId) {
    return { action: "fail_closed", reason: "missing_session_id" };
  }
  return {
    action: "revoke_local",
    accessToken: token,
    sessionId,
    adminSignOutScope: "local",
  };
}

/** Forbidden revoke scopes for ordinary onboarding blocks. */
export const FORBIDDEN_ONBOARDING_REVOKE_SCOPES = ["global", "others"] as const;
