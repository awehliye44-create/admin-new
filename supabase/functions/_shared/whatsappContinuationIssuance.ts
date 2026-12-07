/**
 * Authoritative issuance records for WhatsApp continuation tokens (table whatsapp_continuation_tokens,
 * migration 20270310189000). A valid signature alone is never proof of anything stronger than
 * "someone holding the key minted this"; the issuance row says WHO was given the token and on what basis.
 *
 * basis:
 *   inbound_whatsapp_message     — minted by whatsapp-webhook for a wa_id that just sent a message
 *                                  (request authenticated by Meta X-Hub-Signature-256). The ONLY basis
 *                                  that may ever satisfy phoneVerified.
 *   website_phone_entry          — minted by create-guest-payment-intent for a number typed on onecab.net.
 *                                  Proves nothing about ownership.
 *   derived_from_verified_token  — track token minted by guest-trip-status for a caller who presented a
 *                                  valid token bound to that trip.
 */
// deno-lint-ignore no-explicit-any
type AnyClient = any;

import type { WhatsAppContinuationClaims, WhatsAppContinuationPurpose } from "./whatsappContinuationToken.ts";

export type WhatsAppContinuationIssuanceBasis =
  | "inbound_whatsapp_message"
  | "website_phone_entry"
  | "derived_from_verified_token";

export type WhatsAppContinuationIssuanceRow = {
  jti: string;
  kid: string;
  purpose: WhatsAppContinuationPurpose;
  wa_id: string;
  trip_id: string | null;
  issued_at: string;
  expires_at: string;
  issued_by: string;
  basis: WhatsAppContinuationIssuanceBasis;
  revoked_at: string | null;
  revoked_reason: string | null;
  superseded_at: string | null;
  bound_customer_id: string | null;
  use_count: number;
  last_used_at: string | null;
};

export async function recordWhatsAppContinuationIssuance(
  client: AnyClient,
  input: {
    claims: WhatsAppContinuationClaims;
    issuedBy: string;
    basis: WhatsAppContinuationIssuanceBasis;
  },
): Promise<{ ok: boolean; error?: string }> {
  const c = input.claims;
  if (c.format !== "v2" || !c.jti || c.iat == null) return { ok: false, error: "only v2 tokens are recorded" };
  const { error } = await client.from("whatsapp_continuation_tokens").insert({
    jti: c.jti,
    kid: c.kid,
    purpose: c.purpose,
    wa_id: c.waId,
    trip_id: c.tripId,
    issued_at: new Date(c.iat * 1000).toISOString(),
    expires_at: new Date(c.exp * 1000).toISOString(),
    issued_by: input.issuedBy,
    basis: input.basis,
  });
  if (error) return { ok: false, error: error.message };
  return { ok: true };
}

/**
 * Mark earlier, still-live tokens of the same wa_id + purpose + basis as superseded (latest delivered link wins).
 * Called by the producer only AFTER the new link was actually delivered, so a failed send never strands the
 * customer's previous working link. Supersession only withdraws the phone-verification authority; exact
 * stored-token session access is unaffected.
 */
export async function supersedeOtherWhatsAppContinuationTokens(
  client: AnyClient,
  claims: WhatsAppContinuationClaims,
  basis: WhatsAppContinuationIssuanceBasis,
): Promise<number> {
  if (claims.format !== "v2" || !claims.jti) return 0;
  const { data, error } = await client
    .from("whatsapp_continuation_tokens")
    .update({ superseded_at: new Date().toISOString() })
    .eq("wa_id", claims.waId)
    .eq("purpose", claims.purpose)
    .eq("basis", basis)
    .neq("jti", claims.jti)
    .is("revoked_at", null)
    .is("superseded_at", null)
    .select("jti");
  if (error) {
    console.warn("[wa-continuation] supersede failed", error.message);
    return 0;
  }
  return Array.isArray(data) ? data.length : 0;
}

/**
 * Revocation enforcement for capability consumers (guest-trip-status / -action / -realtime-session).
 * v2 tokens must have a matching, unrevoked issuance row (jti / kid / purpose / wa_id / trip identical) — a
 * revoked or unknown jti is refused even when the signature is valid. Expiry is NOT re-checked here (the
 * token layer owns it; book tokens may be presented expired for exact stored-token session access).
 * Legacy-format claims carry no jti and are accepted only by the token layer's bounded window.
 */
export async function assertWhatsAppContinuationIssuanceLive(
  client: AnyClient,
  claims: WhatsAppContinuationClaims,
): Promise<{ ok: true; row: WhatsAppContinuationIssuanceRow | null } | { ok: false; reason: string }> {
  if (claims.format !== "v2" || !claims.jti) return { ok: true, row: null };
  const row = await loadWhatsAppContinuationIssuance(client, claims.jti);
  if (!row) return { ok: false, reason: "no_issuance_record" };
  if (row.kid !== claims.kid) return { ok: false, reason: "kid_mismatch" };
  if (row.purpose !== claims.purpose) return { ok: false, reason: "purpose_mismatch" };
  if (row.wa_id !== claims.waId) return { ok: false, reason: "wa_id_mismatch" };
  if ((row.trip_id ?? null) !== (claims.tripId ?? null)) return { ok: false, reason: "trip_mismatch" };
  if (row.revoked_at) return { ok: false, reason: "revoked" };
  return { ok: true, row };
}

export async function loadWhatsAppContinuationIssuance(
  client: AnyClient,
  jti: string,
): Promise<WhatsAppContinuationIssuanceRow | null> {
  if (!/^[0-9a-f]{32}$/.test(jti)) return null;
  const { data } = await client
    .from("whatsapp_continuation_tokens")
    .select("jti, kid, purpose, wa_id, trip_id, issued_at, expires_at, issued_by, basis, revoked_at, revoked_reason, superseded_at, bound_customer_id, use_count, last_used_at")
    .eq("jti", jti)
    .maybeSingle();
  return (data as WhatsAppContinuationIssuanceRow | null) ?? null;
}

/** Pure check: does this issuance row vouch for these claims at all (any basis)? */
export function issuanceMatchesClaims(
  row: WhatsAppContinuationIssuanceRow | null,
  claims: WhatsAppContinuationClaims,
  nowSeconds = Math.floor(Date.now() / 1000),
): { ok: true } | { ok: false; reason: string } {
  if (!row) return { ok: false, reason: "no_issuance_record" };
  if (claims.format !== "v2" || !claims.jti) return { ok: false, reason: "legacy_token" };
  if (row.jti !== claims.jti) return { ok: false, reason: "jti_mismatch" };
  if (row.kid !== claims.kid) return { ok: false, reason: "kid_mismatch" };
  if (row.purpose !== claims.purpose) return { ok: false, reason: "purpose_mismatch" };
  if (row.wa_id !== claims.waId) return { ok: false, reason: "wa_id_mismatch" };
  if ((row.trip_id ?? null) !== (claims.tripId ?? null)) return { ok: false, reason: "trip_mismatch" };
  if (row.revoked_at) return { ok: false, reason: "revoked" };
  if (Math.floor(Date.parse(row.expires_at) / 1000) <= nowSeconds) return { ok: false, reason: "expired" };
  return { ok: true };
}

/**
 * Pure check: may this token stand in for phone ownership for `customerId`?
 * Requires basis inbound_whatsapp_message (webhook-authenticated), purpose book, not revoked / superseded /
 * expired, and — identity binding — either unbound or already bound to the same customer.
 */
export function issuanceAllowsVerifiedPhone(
  row: WhatsAppContinuationIssuanceRow | null,
  claims: WhatsAppContinuationClaims,
  customerId: string,
  nowSeconds = Math.floor(Date.now() / 1000),
): { ok: true } | { ok: false; reason: string } {
  const base = issuanceMatchesClaims(row, claims, nowSeconds);
  if (!base.ok) return base;
  const r = row as WhatsAppContinuationIssuanceRow;
  if (r.basis !== "inbound_whatsapp_message") return { ok: false, reason: "basis_not_inbound" };
  if (r.purpose !== "book") return { ok: false, reason: "purpose_not_book" };
  if (r.superseded_at) return { ok: false, reason: "superseded" };
  if (r.bound_customer_id && r.bound_customer_id !== customerId) return { ok: false, reason: "bound_to_other_customer" };
  return { ok: true };
}

/** Bind the token to the customer it verified (first use wins; later different-customer uses are refused). */
export async function bindWhatsAppContinuationToCustomer(
  client: AnyClient,
  jti: string,
  customerId: string,
): Promise<boolean> {
  const { data, error } = await client
    .from("whatsapp_continuation_tokens")
    .update({ bound_customer_id: customerId, last_used_at: new Date().toISOString() })
    .eq("jti", jti)
    .or(`bound_customer_id.is.null,bound_customer_id.eq.${customerId}`)
    .select("jti");
  return !error && Array.isArray(data) && data.length === 1;
}

export async function touchWhatsAppContinuationUse(client: AnyClient, jti: string): Promise<void> {
  try {
    await client.rpc("whatsapp_continuation_touch", { p_jti: jti });
  } catch (_) { /* observability only */ }
}

export async function revokeWhatsAppContinuationTokens(
  client: AnyClient,
  filter: { jti?: string; waId?: string; tripId?: string; purpose?: WhatsAppContinuationPurpose },
  reason: string,
): Promise<number> {
  let q = client
    .from("whatsapp_continuation_tokens")
    .update({ revoked_at: new Date().toISOString(), revoked_reason: reason.slice(0, 200) })
    .is("revoked_at", null);
  if (filter.jti) q = q.eq("jti", filter.jti);
  if (filter.waId) q = q.eq("wa_id", filter.waId);
  if (filter.tripId) q = q.eq("trip_id", filter.tripId);
  if (filter.purpose) q = q.eq("purpose", filter.purpose);
  if (!filter.jti && !filter.waId && !filter.tripId) return 0; // never blanket-revoke
  const { data, error } = await q.select("jti");
  if (error) return 0;
  return Array.isArray(data) ? data.length : 0;
}
