// Lock: create-onboarding-auth-user duplicate identity → HTTP 409 + stable `code: IDENTITY_CONFLICT`
// (directive 2026-12-07 §4). Clients key off the code first, 409 second, wording last.
// The human message stays generic (never discloses whether email or phone matched).
import { assert, assertMatch } from "https://deno.land/std@0.224.0/assert/mod.ts";

const src = Deno.readTextFileSync(
  new URL("../../functions/create-onboarding-auth-user/index.ts", import.meta.url),
);

Deno.test("409 bodies carry the stable IDENTITY_CONFLICT code and the generic message", () => {
  assertMatch(src, /export const IDENTITY_CONFLICT_CODE = "IDENTITY_CONFLICT";/);
  // check_identity_exists path
  assertMatch(
    src,
    /jsonResponse\(\{ error: IDENTITY_CONFLICT_MESSAGE, code: IDENTITY_CONFLICT_CODE \}, 409\)/,
  );
  // GoTrue createUser duplicate path
  assertMatch(
    src,
    /return \{ status: 409, error: IDENTITY_CONFLICT_MESSAGE, code: IDENTITY_CONFLICT_CODE \};/,
  );
  assertMatch(src, /mapped\.code \? \{ error: mapped\.error, code: mapped\.code \} : \{ error: mapped\.error \}/);
  // No per-field disclosure wording may return
  assert(!/This phone number is already registered\./.test(src));
  assert(!/An account with this email already exists\./.test(src));
  // Only duplicate identity maps to 409
  const count409 = (src.match(/\b409\b/g) ?? []).length;
  const countCode = (src.match(/code: IDENTITY_CONFLICT_CODE/g) ?? []).length;
  assert(count409 >= 2 && countCode === 2, `409=${count409} code=${countCode}`);
});
