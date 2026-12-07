/**
 * Signed WhatsApp web continuation tokens (book / track links).
 * Verified server-side only — never embed secrets in onecab.net frontend.
 *
 * v2 (2026-12-07, SEC-2026-12-07-01):
 *   k2.<kid>.<base64url payload>.<hex hmac-sha256>
 *   payload = "2:<purpose>:<waId>:<tripId|''>:<iat>:<exp>:<jti>"
 *   - Dedicated high-entropy key WHATSAPP_CONTINUATION_SIGNING_KEY (≥ 32 chars). Completely separate
 *     from WHATSAPP_WEBHOOK_VERIFY_TOKEN / WHATSAPP_PHONE_NUMBER_ID.
 *   - kid = first 8 hex of sha256(key); WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS is accepted for
 *     verification only, and ONLY while WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS_UNTIL (ISO-8601) is in
 *     the future and at most 7 days away (bounded key rotation + rollback; never an open-ended second key).
 *   - Fail closed: no key (or too short) → WhatsAppContinuationSigningUnavailableError. There is NO
 *     phone-number-id-only fallback.
 *   - Explicit iat / exp (max lifetime 6 h) and a unique jti so issuance can be recorded and revoked
 *     selectively (see whatsappContinuationIssuance.ts).
 *   - Legacy format "<base64url payload>.<hex>" signed with "<verifyToken>:<phoneNumberId>" is verified
 *     ONLY when the caller opts in (acceptLegacy) AND the deployment is inside the bounded migration
 *     window (WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL, ISO-8601, in the future, and never later than the
 *     code-level ceiling WHATSAPP_CONTINUATION_LEGACY_ABSOLUTE_CEILING — the window cannot be renewed by
 *     configuration alone) AND the verify token is non-empty. Legacy claims are flagged format:"legacy" so consumers can refuse them for anything
 *     stronger than exact stored-token capability lookups.
 */

export type WhatsAppContinuationPurpose = "book" | "track";

export type WhatsAppContinuationClaims = {
  purpose: WhatsAppContinuationPurpose;
  waId: string;
  tripId: string | null;
  exp: number;
  /** null for legacy tokens */
  iat: number | null;
  /** null for legacy tokens */
  jti: string | null;
  /** key id the token verified under; "legacy" for legacy material */
  kid: string;
  format: "v2" | "legacy";
};

export class WhatsAppContinuationSigningUnavailableError extends Error {
  constructor(message = "WhatsApp continuation signing key is not configured") {
    super(message);
    this.name = "WhatsAppContinuationSigningUnavailableError";
  }
}

export type WhatsAppContinuationSigningKey = { kid: string; secret: string };

export type WhatsAppContinuationSigning = {
  current: WhatsAppContinuationSigningKey;
  previous: WhatsAppContinuationSigningKey | null;
  /** "<verifyToken>:<phoneNumberId>" — present only inside the bounded legacy window. */
  legacyMaterial: string | null;
  legacyVerifyUntil: number | null;
  /** epoch seconds until which `previous` is honoured; null when no bounded previous key is configured */
  previousUntil: number | null;
};

export const WHATSAPP_CONTINUATION_MIN_KEY_LENGTH = 32;
export const WHATSAPP_CONTINUATION_MAX_TTL_SECONDS = 6 * 60 * 60;
export const WHATSAPP_CONTINUATION_MIN_TTL_SECONDS = 60;
export const WHATSAPP_CONTINUATION_TOKEN_PREFIX = "k2";
/** Previous-key acceptance may never be configured further out than this (seconds). */
export const WHATSAPP_CONTINUATION_PREVIOUS_KEY_MAX_WINDOW_SECONDS = 7 * 24 * 60 * 60;
/**
 * Hard ceiling for legacy-format acceptance (SEC-2026-12-07-01 migration). After this instant legacy tokens are
 * refused regardless of WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL; extending requires a reviewed code change.
 */
export const WHATSAPP_CONTINUATION_LEGACY_ABSOLUTE_CEILING = "2026-12-09T00:00:00Z";
const LEGACY_ABSOLUTE_CEILING_SECONDS = Math.floor(Date.parse(WHATSAPP_CONTINUATION_LEGACY_ABSOLUTE_CEILING) / 1000);

function parseIsoSeconds(raw: string | undefined): number | null {
  const v = (raw ?? "").trim();
  if (!v) return null;
  const ms = Date.parse(v);
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : null;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let mismatch = 0;
  for (let i = 0; i < a.length; i++) mismatch |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return mismatch === 0;
}

function hexFromBytes(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let hex = "";
  for (let i = 0; i < view.length; i++) hex += view[i].toString(16).padStart(2, "0");
  return hex;
}

async function hmacSha256Hex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payload));
  return hexFromBytes(sig);
}

async function sha256Hex(value: string): Promise<string> {
  return hexFromBytes(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

function base64UrlEncode(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function base64UrlDecode(value: string): string | null {
  try {
    const normalized = value.replace(/-/g, "+").replace(/_/g, "/");
    const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

/** Derive the public key id from a secret (first 8 hex of sha256). */
export async function whatsAppContinuationKeyId(secret: string): Promise<string> {
  return (await sha256Hex(secret)).slice(0, 8);
}

export type EnvReader = (name: string) => string | undefined;

/**
 * Resolve signing keys from the environment. Throws WhatsAppContinuationSigningUnavailableError when
 * the dedicated key is missing or too short — callers must fail closed (503), never degrade.
 */
export async function resolveWhatsAppContinuationSigning(
  env: EnvReader = (n) => Deno.env.get(n),
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<WhatsAppContinuationSigning> {
  const currentSecret = env("WHATSAPP_CONTINUATION_SIGNING_KEY")?.trim() ?? "";
  if (currentSecret.length < WHATSAPP_CONTINUATION_MIN_KEY_LENGTH) {
    throw new WhatsAppContinuationSigningUnavailableError();
  }
  // Previous key: verification-only, and only inside an explicit, bounded window.
  const previousSecret = env("WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS")?.trim() ?? "";
  const previousUntilRaw = parseIsoSeconds(env("WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS_UNTIL"));
  let previous: WhatsAppContinuationSigningKey | null = null;
  let previousUntil: number | null = null;
  if (
    previousSecret.length >= WHATSAPP_CONTINUATION_MIN_KEY_LENGTH && previousSecret !== currentSecret &&
    previousUntilRaw !== null && previousUntilRaw > nowSeconds &&
    previousUntilRaw <= nowSeconds + WHATSAPP_CONTINUATION_PREVIOUS_KEY_MAX_WINDOW_SECONDS
  ) {
    previous = { kid: await whatsAppContinuationKeyId(previousSecret), secret: previousSecret };
    previousUntil = previousUntilRaw;
  }

  // Legacy material: only inside the configured window, capped by the code-level absolute ceiling, and never
  // phone-number-id-only (the verify token must be present too).
  let legacyMaterial: string | null = null;
  let legacyVerifyUntil: number | null = null;
  const untilRaw = parseIsoSeconds(env("WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL"));
  if (untilRaw !== null) {
    legacyVerifyUntil = Math.min(untilRaw, LEGACY_ABSOLUTE_CEILING_SECONDS);
    const verifyToken = env("WHATSAPP_WEBHOOK_VERIFY_TOKEN")?.trim() ?? "";
    const phoneNumberId = env("WHATSAPP_PHONE_NUMBER_ID")?.trim() ?? "";
    if (legacyVerifyUntil > nowSeconds && verifyToken && phoneNumberId) {
      legacyMaterial = `${verifyToken}:${phoneNumberId}`;
    }
  }

  return {
    current: { kid: await whatsAppContinuationKeyId(currentSecret), secret: currentSecret },
    previous,
    legacyMaterial,
    legacyVerifyUntil,
    previousUntil,
  };
}

function canonicalPayloadV2(c: {
  purpose: WhatsAppContinuationPurpose;
  waId: string;
  tripId: string | null;
  iat: number;
  exp: number;
  jti: string;
}): string {
  return `2:${c.purpose}:${c.waId}:${c.tripId ?? ""}:${c.iat}:${c.exp}:${c.jti}`;
}

export function clampWhatsAppContinuationTtl(ttlSeconds: number | undefined, fallback = 3600): number {
  const raw = Number.isFinite(ttlSeconds as number) ? Number(ttlSeconds) : fallback;
  return Math.min(WHATSAPP_CONTINUATION_MAX_TTL_SECONDS, Math.max(WHATSAPP_CONTINUATION_MIN_TTL_SECONDS, Math.floor(raw)));
}

export type CreatedWhatsAppContinuationToken = {
  token: string;
  claims: WhatsAppContinuationClaims;
};

/** Mint a v2 token with the current key. Returns the token and its claims (for the issuance record). */
export async function createWhatsAppContinuationToken(
  claims: { purpose: WhatsAppContinuationPurpose; waId: string; tripId?: string | null; ttlSeconds?: number },
  signing: WhatsAppContinuationSigning,
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<CreatedWhatsAppContinuationToken> {
  const waId = claims.waId.trim();
  if (!/^\d{6,20}$/.test(waId)) throw new Error("waId must be digits");
  if (claims.purpose !== "book" && claims.purpose !== "track") throw new Error("invalid purpose");
  const tripId = claims.tripId ? String(claims.tripId) : null;
  if (tripId && tripId.includes(":")) throw new Error("invalid tripId");
  const iat = nowSeconds;
  const exp = iat + clampWhatsAppContinuationTtl(claims.ttlSeconds);
  const jti = crypto.randomUUID().replace(/-/g, "");
  const payload = canonicalPayloadV2({ purpose: claims.purpose, waId, tripId, iat, exp, jti });
  const sig = await hmacSha256Hex(signing.current.secret, payload);
  return {
    token: `${WHATSAPP_CONTINUATION_TOKEN_PREFIX}.${signing.current.kid}.${base64UrlEncode(payload)}.${sig}`,
    claims: { purpose: claims.purpose, waId, tripId, exp, iat, jti, kid: signing.current.kid, format: "v2" },
  };
}

export type VerifyWhatsAppContinuationOptions = {
  /** Return expired claims (caller must then bind to an exact stored token). */
  allowExpired?: boolean;
  /**
   * Accept the legacy single-dot format signed with verifyToken:phoneNumberId. Only honoured inside the
   * bounded migration window and only meaningful for exact stored-token capability lookups.
   */
  acceptLegacy?: boolean;
};

async function verifyLegacy(
  token: string,
  legacyMaterial: string,
  nowSeconds: number,
  allowExpired: boolean,
): Promise<WhatsAppContinuationClaims | null> {
  const dot = token.indexOf(".");
  if (dot <= 0 || token.indexOf(".", dot + 1) !== -1) return null;
  const encoded = token.slice(0, dot);
  const sig = token.slice(dot + 1).toLowerCase();
  const decoded = base64UrlDecode(encoded);
  if (!decoded) return null;
  const expectedSig = await hmacSha256Hex(legacyMaterial, decoded);
  if (!timingSafeEqualHex(sig, expectedSig)) return null;
  const parts = decoded.split(":");
  if (parts.length !== 4) return null;
  const [purpose, waId, tripIdRaw, expRaw] = parts;
  if (purpose !== "book" && purpose !== "track") return null;
  const exp = Number(expRaw);
  if (!Number.isFinite(exp)) return null;
  if (exp <= nowSeconds && !allowExpired) return null;
  if (!waId.trim()) return null;
  return { purpose, waId, tripId: tripIdRaw ? tripIdRaw : null, exp, iat: null, jti: null, kid: "legacy", format: "legacy" };
}

export async function verifyWhatsAppContinuationToken(
  token: string,
  signing: WhatsAppContinuationSigning,
  nowSeconds = Math.floor(Date.now() / 1000),
  options?: VerifyWhatsAppContinuationOptions,
): Promise<WhatsAppContinuationClaims | null> {
  const raw = (token ?? "").trim();
  if (!raw || raw.length > 1024) return null;

  if (!raw.startsWith(`${WHATSAPP_CONTINUATION_TOKEN_PREFIX}.`)) {
    if (!options?.acceptLegacy || !signing.legacyMaterial) return null;
    return await verifyLegacy(raw, signing.legacyMaterial, nowSeconds, options?.allowExpired === true);
  }

  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const [, kid, encoded, sigRaw] = parts;
  const key = signing.current.kid === kid
    ? signing.current
    : signing.previous && signing.previous.kid === kid
    ? signing.previous
    : null;
  if (!key) return null;
  const decoded = base64UrlDecode(encoded);
  if (!decoded) return null;
  const expectedSig = await hmacSha256Hex(key.secret, decoded);
  if (!timingSafeEqualHex(sigRaw.toLowerCase(), expectedSig)) return null;

  const fields = decoded.split(":");
  if (fields.length !== 7 || fields[0] !== "2") return null;
  const [, purpose, waId, tripIdRaw, iatRaw, expRaw, jti] = fields;
  if (purpose !== "book" && purpose !== "track") return null;
  if (!/^\d{6,20}$/.test(waId)) return null;
  const iat = Number(iatRaw);
  const exp = Number(expRaw);
  if (!Number.isFinite(iat) || !Number.isFinite(exp) || exp <= iat) return null;
  if (exp - iat > WHATSAPP_CONTINUATION_MAX_TTL_SECONDS + 1) return null;
  if (iat > nowSeconds + 300) return null; // not yet valid (clock skew tolerance 5 min)
  if (exp <= nowSeconds && !options?.allowExpired) return null;
  if (!/^[0-9a-f]{32}$/.test(jti)) return null;
  return { purpose, waId, tripId: tripIdRaw ? tripIdRaw : null, exp, iat, jti, kid, format: "v2" };
}

export function buildWhatsAppContinuationUrl(
  publicOrigin: string,
  purpose: WhatsAppContinuationPurpose,
  token: string,
): string {
  const base = publicOrigin.replace(/\/+$/, "");
  const path = purpose === "book" ? "/whatsapp-booking" : "/whatsapp-track";
  return `${base}${path}?wa=${encodeURIComponent(token)}`;
}
