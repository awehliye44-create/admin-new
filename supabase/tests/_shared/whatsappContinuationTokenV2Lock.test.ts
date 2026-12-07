/**
 * SEC-2026-12-07-01 — WhatsApp continuation token v2 lock (directive 2026-12-07 11:44 §2/§3).
 *
 * Behavioural: dedicated key, fail-closed, kid rotation + rollback, expiry / max lifetime, tamper, forgery,
 * legacy acceptance only inside the bounded window and only when opted in, identity + purpose binding,
 * issuance-record gating for phone verification (bound customer), selective revocation / supersession.
 * Source: every producer/consumer uses the v2 resolver; no verifyToken:phoneNumberId signing anywhere;
 * create-guest-payment-intent never treats signature alone as phone verification.
 */
import { assert, assertEquals, assertRejects, assertStringIncludes } from "jsr:@std/assert@1";
import {
  createWhatsAppContinuationToken,
  resolveWhatsAppContinuationSigning,
  verifyWhatsAppContinuationToken,
  WHATSAPP_CONTINUATION_MAX_TTL_SECONDS,
  WhatsAppContinuationSigningUnavailableError,
  whatsAppContinuationKeyId,
} from "../../functions/_shared/whatsappContinuationToken.ts";
import {
  issuanceAllowsVerifiedPhone,
  issuanceMatchesClaims,
  type WhatsAppContinuationIssuanceRow,
} from "../../functions/_shared/whatsappContinuationIssuance.ts";

const ROOT = new URL("../../functions/", import.meta.url);
const read = (rel: string) => Deno.readTextFileSync(new URL(rel, ROOT));

const KEY_A = "key-A-0123456789abcdef0123456789abcdef";
const KEY_B = "key-B-0123456789abcdef0123456789abcdef";
const NOW = 1_800_000_000;

function env(map: Record<string, string | undefined>) {
  return (n: string) => map[n];
}

async function legacyToken(material: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(material), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = Array.from(new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload))))
    .map((b) => b.toString(16).padStart(2, "0")).join("");
  const b64 = btoa(payload).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
  return `${b64}.${sig}`;
}

Deno.test("fail closed: missing or short dedicated key throws; phone-id-only signing does not exist", async () => {
  await assertRejects(
    () => resolveWhatsAppContinuationSigning(env({ WHATSAPP_WEBHOOK_VERIFY_TOKEN: "v", WHATSAPP_PHONE_NUMBER_ID: "p" }), NOW),
    WhatsAppContinuationSigningUnavailableError,
  );
  await assertRejects(
    () => resolveWhatsAppContinuationSigning(env({ WHATSAPP_CONTINUATION_SIGNING_KEY: "too-short" }), NOW),
    WhatsAppContinuationSigningUnavailableError,
  );
  const src = read("_shared/whatsappContinuationToken.ts");
  assert(!src.includes("buildWhatsAppContinuationSigningMaterial"), "legacy material builder must be gone");
  // Legacy verify requires BOTH verify token and phone id, and only inside the window.
  assertStringIncludes(src, "if (legacyVerifyUntil > nowSeconds && verifyToken && phoneNumberId)");
});

Deno.test("v2 mint/verify: kid, jti, iat/exp, purpose + identity binding, tamper and forgery rejected", async () => {
  const signing = await resolveWhatsAppContinuationSigning(env({ WHATSAPP_CONTINUATION_SIGNING_KEY: KEY_A }), NOW);
  assertEquals(signing.current.kid, await whatsAppContinuationKeyId(KEY_A));
  assertEquals(signing.legacyMaterial, null);
  const { token, claims } = await createWhatsAppContinuationToken({ purpose: "book", waId: "447700900001", ttlSeconds: 7200 }, signing, NOW);
  assert(token.startsWith(`k2.${signing.current.kid}.`));
  assertEquals(claims.format, "v2");
  assertEquals(claims.iat, NOW);
  assertEquals(claims.exp, NOW + 7200);
  assert(/^[0-9a-f]{32}$/.test(claims.jti!));
  const v = await verifyWhatsAppContinuationToken(token, signing, NOW + 10);
  assertEquals(v?.purpose, "book");
  assertEquals(v?.waId, "447700900001");
  assertEquals(v?.jti, claims.jti);
  // expiry (strict) and allowExpired
  assertEquals(await verifyWhatsAppContinuationToken(token, signing, NOW + 7200), null);
  assertEquals((await verifyWhatsAppContinuationToken(token, signing, NOW + 7200, { allowExpired: true }))?.waId, "447700900001");
  // tamper: payload swap keeps signature → rejected
  const parts = token.split(".");
  const other = (await createWhatsAppContinuationToken({ purpose: "book", waId: "447700900002", ttlSeconds: 7200 }, signing, NOW)).token.split(".");
  assertEquals(await verifyWhatsAppContinuationToken(`${parts[0]}.${parts[1]}.${other[2]}.${parts[3]}`, signing, NOW), null);
  // forgery with a different key → rejected (kid unknown or signature mismatch)
  const forger = await resolveWhatsAppContinuationSigning(env({ WHATSAPP_CONTINUATION_SIGNING_KEY: KEY_B }), NOW);
  const forged = (await createWhatsAppContinuationToken({ purpose: "book", waId: "447700900001", ttlSeconds: 7200 }, forger, NOW)).token;
  assertEquals(await verifyWhatsAppContinuationToken(forged, signing, NOW), null);
  const forgedKidSpoof = `k2.${signing.current.kid}.${forged.split(".")[2]}.${forged.split(".")[3]}`;
  assertEquals(await verifyWhatsAppContinuationToken(forgedKidSpoof, signing, NOW), null);
  // max lifetime clamp
  const long = await createWhatsAppContinuationToken({ purpose: "track", waId: "447700900001", tripId: "t1", ttlSeconds: 10 * 24 * 3600 }, signing, NOW);
  assertEquals(long.claims.exp - long.claims.iat!, WHATSAPP_CONTINUATION_MAX_TTL_SECONDS);
  // invalid inputs
  await assertRejects(() => createWhatsAppContinuationToken({ purpose: "book", waId: "not-digits" }, signing, NOW));
});

Deno.test("bounded key rotation: previous key verifies, current signs; rollback verifies tokens from the new key", async () => {
  const a = await resolveWhatsAppContinuationSigning(env({ WHATSAPP_CONTINUATION_SIGNING_KEY: KEY_A }), NOW);
  const tokA = (await createWhatsAppContinuationToken({ purpose: "track", waId: "447700900003", tripId: "trip-9", ttlSeconds: 3600 }, a, NOW)).token;
  // rotate: B current, A previous
  const rotated = await resolveWhatsAppContinuationSigning(env({ WHATSAPP_CONTINUATION_SIGNING_KEY: KEY_B, WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS: KEY_A }), NOW);
  assertEquals((await verifyWhatsAppContinuationToken(tokA, rotated, NOW + 5))?.tripId, "trip-9");
  const tokB = (await createWhatsAppContinuationToken({ purpose: "track", waId: "447700900003", tripId: "trip-9", ttlSeconds: 3600 }, rotated, NOW)).token;
  assert(tokB.startsWith(`k2.${rotated.current.kid}.`));
  // rollback: A current, B previous → tokens minted under B still verify
  const rolledBack = await resolveWhatsAppContinuationSigning(env({ WHATSAPP_CONTINUATION_SIGNING_KEY: KEY_A, WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS: KEY_B }), NOW);
  assertEquals((await verifyWhatsAppContinuationToken(tokB, rolledBack, NOW + 5))?.tripId, "trip-9");
  // after retiring A entirely, A tokens are dead
  const bOnly = await resolveWhatsAppContinuationSigning(env({ WHATSAPP_CONTINUATION_SIGNING_KEY: KEY_B }), NOW);
  assertEquals(await verifyWhatsAppContinuationToken(tokA, bOnly, NOW + 5), null);
});

Deno.test("legacy tokens: rejected by default; accepted only with acceptLegacy inside the bounded window; oracle-shaped tokens never reach non-capability paths", async () => {
  const legacyMaterial = "verify-tok:phone-id";
  const oracleShaped = await legacyToken(legacyMaterial, `book:447700900004::${NOW + 7200}`);
  const legacyTrack = await legacyToken(legacyMaterial, `track:447700900004:trip-7:${NOW + 3600}`);
  const base = { WHATSAPP_CONTINUATION_SIGNING_KEY: KEY_A, WHATSAPP_WEBHOOK_VERIFY_TOKEN: "verify-tok", WHATSAPP_PHONE_NUMBER_ID: "phone-id" };
  // No window configured → legacy material absent → legacy always rejected even when opted in.
  const noWindow = await resolveWhatsAppContinuationSigning(env(base), NOW);
  assertEquals(noWindow.legacyMaterial, null);
  assertEquals(await verifyWhatsAppContinuationToken(oracleShaped, noWindow, NOW, { acceptLegacy: true }), null);
  // Window in the future → legacy verifies only with acceptLegacy, flagged format legacy.
  const inWindow = await resolveWhatsAppContinuationSigning(
    env({ ...base, WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL: new Date((NOW + 6 * 3600) * 1000).toISOString() }), NOW);
  assertEquals(await verifyWhatsAppContinuationToken(oracleShaped, inWindow, NOW), null, "default (no acceptLegacy) must reject");
  const l = await verifyWhatsAppContinuationToken(legacyTrack, inWindow, NOW, { acceptLegacy: true });
  assertEquals(l?.format, "legacy");
  assertEquals(l?.jti, null);
  // Window elapsed → rejected.
  const after = await resolveWhatsAppContinuationSigning(
    env({ ...base, WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL: new Date((NOW - 1) * 1000).toISOString() }), NOW);
  assertEquals(after.legacyMaterial, null);
  assertEquals(await verifyWhatsAppContinuationToken(legacyTrack, after, NOW, { acceptLegacy: true }), null);
  // Phone-id-only legacy material is never constructed.
  const noVerifyTok = await resolveWhatsAppContinuationSigning(
    env({ WHATSAPP_CONTINUATION_SIGNING_KEY: KEY_A, WHATSAPP_PHONE_NUMBER_ID: "phone-id", WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL: new Date((NOW + 3600) * 1000).toISOString() }), NOW);
  assertEquals(noVerifyTok.legacyMaterial, null);
  // Legacy claims can never satisfy issuance checks (no jti) → never phone-verified, never out-of-area.
  assertEquals(issuanceMatchesClaims(null, l!, NOW).ok, false);
});

function row(over: Partial<WhatsAppContinuationIssuanceRow>): WhatsAppContinuationIssuanceRow {
  return {
    jti: "a".repeat(32), kid: "deadbeef", purpose: "book", wa_id: "447700900005", trip_id: null,
    issued_at: new Date(NOW * 1000).toISOString(), expires_at: new Date((NOW + 7200) * 1000).toISOString(),
    issued_by: "whatsapp-webhook", basis: "inbound_whatsapp_message", revoked_at: null, revoked_reason: null,
    superseded_at: null, bound_customer_id: null, use_count: 0, last_used_at: null, ...over,
  };
}
const CLAIMS = { purpose: "book" as const, waId: "447700900005", tripId: null, exp: NOW + 7200, iat: NOW, jti: "a".repeat(32), kid: "deadbeef", format: "v2" as const };

Deno.test("phone verification requires an authoritative inbound-WhatsApp issuance bound to the same customer", () => {
  assertEquals(issuanceAllowsVerifiedPhone(row({}), CLAIMS, "cust-1", NOW).ok, true);
  assertEquals(issuanceAllowsVerifiedPhone(null, CLAIMS, "cust-1", NOW), { ok: false, reason: "no_issuance_record" });
  assertEquals(issuanceAllowsVerifiedPhone(row({ basis: "website_phone_entry" }), CLAIMS, "cust-1", NOW), { ok: false, reason: "basis_not_inbound" });
  assertEquals(issuanceAllowsVerifiedPhone(row({ basis: "derived_from_verified_token" }), CLAIMS, "cust-1", NOW), { ok: false, reason: "basis_not_inbound" });
  assertEquals(issuanceAllowsVerifiedPhone(row({ wa_id: "447700900099" }), CLAIMS, "cust-1", NOW), { ok: false, reason: "wa_id_mismatch" });
  assertEquals(issuanceAllowsVerifiedPhone(row({ kid: "00000000" }), CLAIMS, "cust-1", NOW), { ok: false, reason: "kid_mismatch" });
  assertEquals(issuanceAllowsVerifiedPhone(row({ revoked_at: new Date().toISOString() }), CLAIMS, "cust-1", NOW), { ok: false, reason: "revoked" });
  assertEquals(issuanceAllowsVerifiedPhone(row({ superseded_at: new Date().toISOString() }), CLAIMS, "cust-1", NOW), { ok: false, reason: "superseded" });
  assertEquals(issuanceAllowsVerifiedPhone(row({}), CLAIMS, "cust-1", NOW + 7200), { ok: false, reason: "expired" });
  // replay to a different identity is refused; same identity is allowed
  assertEquals(issuanceAllowsVerifiedPhone(row({ bound_customer_id: "cust-2" }), CLAIMS, "cust-1", NOW), { ok: false, reason: "bound_to_other_customer" });
  assertEquals(issuanceAllowsVerifiedPhone(row({ bound_customer_id: "cust-1" }), CLAIMS, "cust-1", NOW).ok, true);
  // purpose binding
  assertEquals(issuanceAllowsVerifiedPhone(row({ purpose: "track" }), { ...CLAIMS, purpose: "track" }, "cust-1", NOW), { ok: false, reason: "purpose_not_book" });
  assertEquals(issuanceMatchesClaims(row({ purpose: "track" }), CLAIMS, NOW), { ok: false, reason: "purpose_mismatch" });
});

Deno.test("source lock: producers/consumers use the v2 resolver; no shared-secret signing; strict paths never accept legacy or signature-only", () => {
  const files = [
    "_shared/whatsappWorkflow.ts",
    "guest-trip-action/index.ts",
    "guest-trip-realtime-session/index.ts",
    "guest-trip-status/index.ts",
    "create-guest-payment-intent/index.ts",
    "whatsapp-booking-out-of-area-notify/index.ts",
  ];
  for (const f of files) {
    const src = read(f);
    assert(!src.includes("buildWhatsAppContinuationSigningMaterial"), `${f} still builds legacy material`);
    assertStringIncludes(src, "resolveWhatsAppContinuationSigning", f);
    assertStringIncludes(src, "WhatsAppContinuationSigningUnavailableError", f);
    assert(!/WHATSAPP_WEBHOOK_VERIFY_TOKEN.*signing|signing.*WHATSAPP_WEBHOOK_VERIFY_TOKEN/s.test(src.replace(/\/\/.*$/gm, "")) || f === "_shared/whatsappWorkflow.ts" && !src.includes("degraded"), `${f} derives signing from webhook verify token`);
  }
  // Producers record issuance.
  const workflow = read("_shared/whatsappWorkflow.ts");
  assertEquals((workflow.match(/recordWhatsAppContinuationIssuance\(/g) ?? []).length, 2);
  assertStringIncludes(workflow, 'basis: "inbound_whatsapp_message"');
  assertStringIncludes(workflow, "supersedePrevious: true");
  const cgpi = read("create-guest-payment-intent/index.ts");
  assert(!cgpi.includes("phoneVerified"), "boolean phoneVerified removed");
  assertStringIncludes(cgpi, "verifyPhoneOwnership");
  assertStringIncludes(cgpi, "issuanceAllowsVerifiedPhone");
  assertStringIncludes(cgpi, "bindWhatsAppContinuationToCustomer");
  assertStringIncludes(cgpi, 'basis: "website_phone_entry"');
  assertStringIncludes(cgpi, 'issuance.basis === "inbound_whatsapp_message"');
  assert(!/verifyWhatsAppContinuationToken\([^)]*acceptLegacy/.test(cgpi), "financial path must not accept legacy tokens");
  assert(!/verifyWhatsAppContinuationToken\([^)]*allowExpired/.test(cgpi), "financial path must not accept expired tokens");
  const ooa = read("whatsapp-booking-out-of-area-notify/index.ts");
  assertStringIncludes(ooa, "issuanceMatchesClaims");
  assert(!/acceptLegacy|allowExpired/.test(ooa));
  // Session consumers: legacy only via acceptLegacy; book allowExpired stays book-only (H3) and bound to stored token.
  for (const f of ["guest-trip-action/index.ts", "guest-trip-realtime-session/index.ts", "guest-trip-status/index.ts"]) {
    const src = read(f);
    assertStringIncludes(src, "acceptLegacy: true", f);
    assertStringIncludes(src, 'stale?.purpose === "book"', f);
    assertStringIncludes(src, 'contains("booking_snapshot", { continuation_token: token })'.replace("token", f.includes("status") ? "token" : "token"), f);
  }
  const status = read("guest-trip-status/index.ts");
  assertStringIncludes(status, 'basis: "derived_from_verified_token"');
  assertStringIncludes(status, 'claims.format === "v2" &&'); // legacy tokens are always upgraded
  // Migration: issuance table with immutable identity + write-once binding + no blanket delete.
  const mig = read("../migrations/20270310189000_whatsapp_continuation_token_issuance.sql");
  assertStringIncludes(mig, "CREATE TABLE IF NOT EXISTS public.whatsapp_continuation_tokens");
  assertStringIncludes(mig, "bound_customer_id is write-once");
  assertStringIncludes(mig, "revocation is permanent");
  const issuance = read("_shared/whatsappContinuationIssuance.ts");
  assertStringIncludes(issuance, "if (!filter.jti && !filter.waId && !filter.tripId) return 0; // never blanket-revoke");
});
