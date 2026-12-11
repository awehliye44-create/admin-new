/**
 * #GUARD-ONBOARDING-SESSION-REVOKE — blocked onboarding must never global-sign-out
 * a shared auth.users identity (Customer + Driver sibling sessions).
 */
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  decideOnboardingSessionRevoke,
  extractBearerAccessToken,
  FORBIDDEN_ONBOARDING_REVOKE_SCOPES,
} from "../../functions/guard-onboarding-login/lib/onboardingLoginSessionRevokeSSOT.ts";

async function readRel(rel: string): Promise<string> {
  return await Deno.readTextFile(new URL(`../../${rel}`, import.meta.url));
}

Deno.test("decideOnboardingSessionRevoke requires token + session_id", () => {
  assertEquals(
    decideOnboardingSessionRevoke({
      accessToken: null,
      sessionId: "11111111-1111-4111-8111-111111111111",
    }).action,
    "fail_closed",
  );
  assertEquals(
    decideOnboardingSessionRevoke({
      accessToken: "eyJhbGciOiJIUzI1NiJ9.e30.x",
      sessionId: null,
    }).action,
    "fail_closed",
  );
  const ok = decideOnboardingSessionRevoke({
    accessToken: "eyJhbGciOiJIUzI1NiJ9.e30.x",
    sessionId: "11111111-1111-4111-8111-111111111111",
  });
  assertEquals(ok.action, "revoke_local");
  if (ok.action === "revoke_local") {
    assertEquals(ok.adminSignOutScope, "local");
  }
});

Deno.test("extractBearerAccessToken strips Bearer prefix", () => {
  assertEquals(extractBearerAccessToken("Bearer abc.def.ghi"), "abc.def.ghi");
  assertEquals(extractBearerAccessToken(null), null);
});

Deno.test("guard-onboarding-login uses local scope only — never global", async () => {
  const edge = await readRel("functions/guard-onboarding-login/index.ts");
  assert(edge.includes("decideOnboardingSessionRevoke"));
  assert(edge.includes("extractBearerAccessToken"));
  assert(edge.includes("resolveAuthSessionIdFromClaims"));
  assert(edge.includes('revokeDecision.adminSignOutScope'));
  assert(!edge.includes('signOut(user.id, "global")'));
  assert(!edge.includes('signOut(user.id, \'global\')'));
  for (const scope of FORBIDDEN_ONBOARDING_REVOKE_SCOPES) {
    assert(
      !new RegExp(`admin\\.signOut\\([^)]*["']${scope}["']\\)`).test(edge),
      `forbidden admin.signOut scope ${scope}`,
    );
  }
  assert(edge.includes('"local"') || edge.includes("adminSignOutScope"));
});
