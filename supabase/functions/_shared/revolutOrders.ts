// Revolut Merchant Orders API wrapper used by customer-checkout edge functions.
// All amounts are integer minor units (e.g. pence) — Revolut's Orders API
// (versions 2024-09-01+) accepts and returns amounts as integer minor units.
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import {
  revolutMerchantRequest,
  type RevolutApiError,
} from "./revolutApi.ts";
import type { RevolutCustomerRef } from "./revolutCustomers.ts";
import { buildCreateRevolutOrderRequestBody } from "./revolutPreauthCustomerAttach.ts";
import type { ProviderEnvironment } from "./paymentProviders/types.ts";
import type { RevolutCitBrowserEnvironment } from "./revolutCitBrowserEnvironmentSSOT.ts";

/**
 * Increment authorisation requires a Merchant API version that exposes
 * POST /orders/{id}/increment-authorisation. Scoped to increment only —
 * other order ops keep REVOLUT_MERCHANT_API_VERSION (2024-09-01).
 * @see https://developer.revolut.com/docs/merchant/increment-authorisation
 */
export const REVOLUT_INCREMENT_API_VERSION = "2026-04-20";

export type RevolutOrderState =
  | "PENDING"
  | "PROCESSING"
  | "AUTHORISED"
  | "COMPLETED"
  | "CANCELLED"
  | "FAILED"
  | "REFUNDED";

export interface RevolutOrder {
  id: string;
  token?: string;
  public_id?: string;
  checkout_url?: string;
  state?: RevolutOrderState | string;
  amount?: number;
  /** Provider-confirmed authorised total (minor units) for pre-auth / increment flows. */
  authorised_amount?: number;
  /** Captured/completed amount after partial or full capture (minor units). */
  completed_amount?: number;
  currency?: string;
  capture_mode?: string;
  /** Revolut authorisation capture deadline (ISO). Persist — never invent a TTL. */
  capture_deadline?: string;
  /** Required for same-order incremental authorisation. */
  authorisation_type?: string;
  merchant_order_ext_ref?: string;
  metadata?: Record<string, string>;
  payments?: Array<{
    id?: string;
    state?: string;
    amount?: number;
    authorised_amount?: number;
    decline_reason?: string;
    authentication_challenge?: {
      type?: string;
      acs_url?: string;
    };
    payment_method?: {
      type?: string;
      /** Scheme / brand only — never persist last_four / tokens. */
      brand?: string;
      card_brand?: string;
    };
  }>;
  incremental_authorisations?: Array<{
    id?: string;
    amount?: number;
    /** New cumulative authorised total for this increment (not a delta). */
    new_amount?: number;
    old_amount?: number;
    state?: string;
    created_at?: string;
    reference?: string;
    /** Issuer/network reason when state is declined or failed (often null). */
    reason?: string;
    decline_reason?: string;
  }>;
  /** Present when increment POST returns the increment object instead of a full order. */
  new_amount?: number;
  old_amount?: number;
}

export type RevolutOrderPayment = {
  id: string;
  order_id?: string;
  token?: string;
  state?: string;
  amount?: number;
  currency?: string;
  authentication_challenge?: {
    type?: string;
    acs_url?: string;
  };
  payment_method?: {
    type?: string;
    id?: string;
    /** Modern Merchant API (2024-09-01+) uses brand / last_four. */
    brand?: string;
    card_brand?: string;
    card_last_four?: string;
    last_four?: string;
    /** Legacy nested card block (order.payments embed). */
    card?: {
      card_brand?: string;
      brand?: string;
      card_last_four?: string;
      last_four?: string;
      card_expiry?: string;
      card_expiry_month?: number;
      card_expiry_year?: number;
      expiry_month?: number;
      expiry_year?: number;
    };
    saved_payment_method?: {
      id?: string;
      type?: string;
    };
  };
  saved_payment_method?: {
    id?: string;
    type?: string;
  };
  decline_reason?: string;
};

export interface CreateOrderParams {
  environment: ProviderEnvironment;
  secretKey: string;
  amountMinor: number;
  currency: string;                       // ISO 4217, uppercased inside
  tripId: string;
  description?: string;
  metadata?: Record<string, string>;
  /** Required for savePaymentMethodFor / saved card reuse in Revolut Checkout. */
  customer?: RevolutCustomerRef;
  /**
   * When true (default for booking holds), sets authorisation_type=pre_authorisation
   * so same-order incremental authorisation is eligible later.
   */
  enableIncrementalAuthorisation?: boolean;
  /** Hosted checkout return after successful authorisation. */
  redirectUrl?: string | null;
  captureMode?: "manual" | "automatic";
  merchantOrderExtRef?: string;
}

/**
 * Create a Revolut order with manual capture.
 * Booking holds default to authorisation_type=pre_authorisation (required for
 * later same-order increments). Response includes `token` for native checkout.
 */
/** Hosted checkout URL for an order: provider checkout_url, else derived from token. */
export function resolveRevolutCheckoutUrl(
  order: Pick<RevolutOrder, "checkout_url" | "token"> | null | undefined,
  environment: ProviderEnvironment,
): string | null {
  const direct = typeof order?.checkout_url === "string" ? order.checkout_url.trim() : "";
  if (direct) return direct;
  const token = typeof order?.token === "string" ? order.token.trim() : "";
  if (!token) return null;
  const host = environment === "live" ? "checkout.revolut.com" : "sandbox-checkout.revolut.com";
  return `https://${host}/payment-link/${encodeURIComponent(token)}`;
}

export async function createRevolutOrder(p: CreateOrderParams): Promise<RevolutOrder> {
  return await revolutMerchantRequest<RevolutOrder>(
    p.environment,
    p.secretKey,
    "/orders",
    {
      method: "POST",
      body: JSON.stringify(buildCreateRevolutOrderRequestBody({
        amountMinor: p.amountMinor,
        currency: p.currency,
        tripId: p.tripId,
        description: p.description,
        metadata: p.metadata,
        customer: p.customer,
        enableIncrementalAuthorisation: p.enableIncrementalAuthorisation,
        redirectUrl: p.redirectUrl,
        captureMode: p.captureMode,
        merchantOrderExtRef: p.merchantOrderExtRef,
      })),
    },
  );
}

export async function retrieveRevolutOrder(
  environment: ProviderEnvironment,
  secretKey: string,
  orderId: string,
): Promise<RevolutOrder> {
  return await revolutMerchantRequest<RevolutOrder>(
    environment,
    secretKey,
    `/orders/${orderId}`,
  );
}

export async function listRevolutOrderPayments(
  environment: ProviderEnvironment,
  secretKey: string,
  orderId: string,
): Promise<RevolutOrderPayment[]> {
  const data = await revolutMerchantRequest<RevolutOrderPayment[] | { payments?: RevolutOrderPayment[] }>(
    environment,
    secretKey,
    `/orders/${orderId}/payments`,
    { method: "GET" },
  );
  if (Array.isArray(data)) return data;
  return data.payments ?? [];
}

export type RevolutCustomerPaymentMethod = {
  id: string;
  type?: string;
  saved_for?: string;
  method_details?: Record<string, unknown>;
};

/** List merchant-scoped saved payment methods for a Revolut customer. */
export async function listRevolutCustomerPaymentMethods(
  environment: ProviderEnvironment,
  secretKey: string,
  revolutCustomerId: string,
): Promise<RevolutCustomerPaymentMethod[]> {
  const response = await revolutMerchantRequest<{
    payment_methods?: RevolutCustomerPaymentMethod[];
  }>(
    environment,
    secretKey,
    `/customers/${encodeURIComponent(revolutCustomerId)}/payment-methods?only_merchant=false`,
  );
  return Array.isArray(response.payment_methods) ? response.payment_methods : [];
}

/**
 * Pay an existing order with a reusable saved payment method id.
 *
 * Book / create-preauth ALWAYS passes initiator="customer" (CIT), including
 * when the credential was vaulted with savePaymentMethodFor=merchant.
 * `initiator: "merchant"` is reserved for genuine off-session ONECAB actions
 * (not Book) — see revolutSavedCardMitMandate.draft.ts (unwired).
 *
 * For initiator=customer, Revolut requires a validated browser `environment`
 * (see revolutCitBrowserEnvironmentSSOT). Callers must pass a fail-closed
 * validated env — never invent defaults here.
 *
 * Challenge: response may include state=authentication_challenge and
 * authentication_challenge.acs_url → client CUSTOMER_ACTION_REQUIRED.
 */
export async function payRevolutOrderWithSavedCard(
  environment: ProviderEnvironment,
  secretKey: string,
  orderId: string,
  savedPaymentMethodId: string,
  browserEnvironment: RevolutCitBrowserEnvironment | null,
  initiator: "customer" | "merchant" = "customer",
): Promise<RevolutOrderPayment> {
  return await revolutMerchantRequest<RevolutOrderPayment>(
    environment,
    secretKey,
    `/orders/${orderId}/payments`,
    {
      method: "POST",
      body: JSON.stringify({
        saved_payment_method: {
          type: "card",
          id: savedPaymentMethodId,
          initiator,
          ...(browserEnvironment ? { environment: browserEnvironment } : {}),
        },
      }),
    },
  );
}

/** Revolut Address shape for Google Pay Pay-for-order (official Merchant API). */
export type GooglePayBillingAddress = {
  street_line_1?: string;
  street_line_2?: string;
  region?: string;
  city?: string;
  country_code?: string;
  postcode?: string;
};

export type PayGooglePayParams = {
  environment: ProviderEnvironment;
  secretKey: string;
  orderId: string;
  googlePayToken: string;
  cardholderName?: string | null;
  billingAddress?: GooglePayBillingAddress | null;
  /** Optional 3DS environment enrichment from the Edge request (never logged). */
  browserEnvironment?: {
    client_ip?: string | null;
    user_agent?: string | null;
  } | null;
};

/** Sanitised token diagnostics — never includes token content. */
export function inspectGooglePayTokenShape(token: string): {
  token_len: number;
  token_is_json_object: boolean;
  token_looks_truncated: boolean;
  token_protocol_version: string | null;
  token_top_level_keys: string[];
} {
  const trimmed = String(token ?? "").trim();
  let token_is_json_object = false;
  let token_protocol_version: string | null = null;
  let token_top_level_keys: string[] = [];
  if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      token_is_json_object =
        Boolean(parsed) && typeof parsed === "object" && !Array.isArray(parsed);
      if (token_is_json_object) {
        const obj = parsed as Record<string, unknown>;
        token_top_level_keys = Object.keys(obj).sort();
        const protocol = obj.protocolVersion;
        token_protocol_version =
          typeof protocol === "string" && protocol.trim() ? protocol.trim() : null;
      }
    } catch {
      token_is_json_object = false;
    }
  }
  // Google Pay encrypted tokens are large JSON blobs; order UUIDs are ~36 chars.
  return {
    token_len: trimmed.length,
    token_is_json_object,
    token_looks_truncated: trimmed.length > 0 && trimmed.length < 80,
    token_protocol_version,
    token_top_level_keys,
  };
}

/** Sanitised postcode diagnostics — never includes the postcode value. */
export function inspectGooglePayPostcodeShape(postcode: string): {
  postcode_len: number;
  postcode_compact_len: number;
  postcode_has_letter: boolean;
  postcode_has_digit: boolean;
} {
  const trimmed = String(postcode ?? "").trim();
  const compact = trimmed.toUpperCase().replace(/\s+/g, "");
  return {
    postcode_len: trimmed.length,
    postcode_compact_len: compact.length,
    postcode_has_letter: /[A-Z]/i.test(compact),
    postcode_has_digit: /\d/.test(compact),
  };
}

/**
 * UK outward+inward spacing for Revolut Address.postcode.
 * Wallet often returns compact "MK44PY"; success-era accepts used "MK4 4PY".
 * Non-GB codes are left unchanged. Never invents a postcode.
 */
export function normalizeGooglePayPostcodeForRevolut(
  postcode: string,
  countryCode?: string | null,
): string {
  const trimmed = String(postcode ?? "").trim();
  if (!trimmed) return trimmed;
  const country = String(countryCode ?? "GB").trim().toUpperCase() || "GB";
  if (country !== "GB" && country !== "UK") return trimmed;
  const compact = trimmed.toUpperCase().replace(/\s+/g, "");
  // Standard UK domestic: 2–4 char outward + 3 char inward (e.g. M11AE, EC1A1BB, MK44PY).
  if (/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(compact)) {
    return `${compact.slice(0, -3)} ${compact.slice(-3)}`;
  }
  return trimmed;
}

/** Only forward real client IPs to Revolut — never "unknown" / garbage. */
export function isPlausibleGooglePayClientIp(ip: string | null | undefined): boolean {
  const value = String(ip ?? "").trim();
  if (!value || value.toLowerCase() === "unknown") return false;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)) return true;
  // Compressed IPv6 (enough to accept Edge/CDN forwarded values).
  if (value.includes(":") && /^[0-9a-f:]+$/i.test(value)) return true;
  return false;
}

/**
 * RN/Supabase invokes often advertise okhttp — omit that as Revolut browser UA.
 * Prefer a stable app identifier when the transport UA is not browser-like.
 */
export function resolveGooglePayBrowserUserAgent(
  raw: string | null | undefined,
): string | undefined {
  const value = String(raw ?? "").trim();
  if (!value) return "ONECAB-Customer-Android";
  if (/^okhttp\b/i.test(value)) return "ONECAB-Customer-Android";
  return value;
}

/**
 * Google Pay Pay-for-order API version.
 * Scoped to this call only — create-order / Apple Pay / card stay on
 * REVOLUT_MERCHANT_API_VERSION. 2026-04-20 is already used for increment +
 * payment retrieve; aligns GP pay with current Merchant payment ops without a
 * global version bump.
 */
export const REVOLUT_GOOGLE_PAY_API_VERSION = "2026-04-20";

/**
 * Submit encrypted Google Pay token to Revolut Pay-for-order.
 * Official: gateway=revolut, gatewayMerchantId=order token (client-side).
 * Body: payment_method.type=google_pay + token (+ cardholder_name / billing_address).
 * Never logs the token. Never re-parse / re-stringify the encrypted token.
 */
export async function payRevolutOrderWithGooglePay(
  p: PayGooglePayParams,
): Promise<RevolutOrderPayment> {
  const billing = p.billingAddress ?? {};
  const country = (billing.country_code ?? "GB").trim().toUpperCase() || "GB";
  const postcodeRaw = (billing.postcode ?? "").trim();
  const postcode = normalizeGooglePayPostcodeForRevolut(postcodeRaw, country);
  // Revolut Merchant Pay-for-order requires a real postcode. Never invent
  // "000000". Do not blacklist genuine UK postcodes (e.g. SW1A 1AA).
  const postcodeCompact = postcode.toUpperCase().replace(/\s+/g, "");
  const fabricated = !postcode || /^0+$/.test(postcodeCompact);
  if (fabricated) {
    throw {
      message: "postcode is empty",
      status: 400,
      body: { code: "validation", message: "postcode is empty" },
    } satisfies RevolutApiError;
  }

  const token = String(p.googlePayToken ?? "").trim();
  const tokenShape = inspectGooglePayTokenShape(token);
  if (!token || tokenShape.token_looks_truncated || !tokenShape.token_is_json_object) {
    throw {
      message: "google_pay_token is invalid",
      status: 400,
      body: {
        code: "validation",
        message: "google_pay_token is invalid",
        ...tokenShape,
      },
    } satisfies RevolutApiError;
  }

  const cardholder =
    (typeof p.cardholderName === "string" && p.cardholderName.trim()) ||
    "Cardholder";

  const street1 = (billing.street_line_1 ?? "").trim();
  const street2 = (billing.street_line_2 ?? "").trim();
  const region = (billing.region ?? "").trim();
  const city = (billing.city ?? "").trim();
  const clientIpRaw = String(p.browserEnvironment?.client_ip ?? "").trim();
  const clientIp = isPlausibleGooglePayClientIp(clientIpRaw) ? clientIpRaw : "";
  const userAgent = resolveGooglePayBrowserUserAgent(
    p.browserEnvironment?.user_agent,
  );

  // Match Revolut Android server-to-server example shape (required postcode +
  // country_code; optional lines only when Wallet supplied them).
  return await revolutMerchantRequest<RevolutOrderPayment>(
    p.environment,
    p.secretKey,
    `/orders/${p.orderId}/payments`,
    {
      method: "POST",
      body: JSON.stringify({
        payment_method: {
          type: "google_pay",
          token,
          cardholder_name: cardholder,
          billing_address: {
            ...(street1 ? { street_line_1: street1 } : {}),
            ...(street2 ? { street_line_2: street2 } : {}),
            ...(region ? { region } : {}),
            ...(city ? { city } : {}),
            country_code: country,
            postcode,
          },
          environment: {
            // Official Revolut Android S2S Google Pay guide: only `browser` is supported.
            type: "browser",
            time_zone_utc_offset: 0,
            color_depth: 48,
            screen_width: 1080,
            screen_height: 1920,
            java_enabled: false,
            challenge_window_width: 360,
            browser_url: "https://onecab.app",
            locale: "en-GB",
            accept_header: "application/json",
            ...(clientIp ? { client_ip: clientIp } : {}),
            ...(userAgent ? { user_agent: userAgent } : {}),
          },
        },
      }),
    },
    REVOLUT_GOOGLE_PAY_API_VERSION,
  );
}

export async function retrieveRevolutOrderPayment(
  environment: ProviderEnvironment,
  secretKey: string,
  paymentId: string,
): Promise<RevolutOrderPayment> {
  return await revolutMerchantRequest<RevolutOrderPayment>(
    environment,
    secretKey,
    `/payments/${paymentId}`,
    { method: "GET" },
    "2026-04-20",
  );
}

export function extractRevolutSavedCardPaymentMethodId(
  payment: RevolutOrderPayment | null | undefined,
): string | null {
  if (!payment) return null;

  const nestedSaved = payment.payment_method?.saved_payment_method?.id
    ?? payment.saved_payment_method?.id;
  if (typeof nestedSaved === "string" && nestedSaved.trim()) {
    return nestedSaved.trim();
  }

  // Never use payment_method.id — that is a one-time payment reference, not reusable.
  return null;
}

const REVOLUT_PAYMENT_AUTHORISED = new Set([
  "AUTHORISED",
  "AUTHORIZED",
  "CAPTURED",
  "COMPLETED",
]);

const REVOLUT_PAYMENT_FAILED = new Set([
  "DECLINED",
  "FAILED",
  "CANCELLED",
  "CANCELED",
]);

export function isRevolutPaymentAuthorisedState(state: string | null | undefined): boolean {
  return REVOLUT_PAYMENT_AUTHORISED.has(String(state ?? "").toUpperCase());
}

export function isRevolutPaymentFailedState(state: string | null | undefined): boolean {
  return REVOLUT_PAYMENT_FAILED.has(String(state ?? "").toUpperCase());
}

export function isRevolutPaymentAuthenticationChallenge(
  payment: RevolutOrderPayment | null | undefined,
): boolean {
  return String(payment?.state ?? "").toLowerCase() === "authentication_challenge";
}

/** Manual capture of an authorised order. Amount defaults to full authorised. */
export async function captureRevolutOrder(
  environment: ProviderEnvironment,
  secretKey: string,
  orderId: string,
  amountMinor?: number,
): Promise<RevolutOrder> {
  return await revolutMerchantRequest<RevolutOrder>(
    environment,
    secretKey,
    `/orders/${orderId}/capture`,
    {
      method: "POST",
      body: JSON.stringify(amountMinor != null ? { amount: amountMinor } : {}),
    },
  );
}

function positiveMinorUnits(value: unknown): number {
  const n = Math.round(Number(value));
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function isRevolutAuthorisedState(state: unknown): boolean {
  const s = String(state ?? "").toUpperCase();
  return s === "AUTHORISED" || s === "AUTHORIZED";
}

/**
 * Provider-confirmed authorised TOTAL in minor units.
 *
 * Revolut increment responses often omit order.authorised_amount (null) and
 * expose the current total on payments[].authorised_amount and/or
 * incremental_authorisations[].new_amount (already a TOTAL, never a delta).
 *
 * Take the maximum current-total representation. Never sum 495+695.
 */
export function revolutProviderAuthorisedTotalPence(
  order: RevolutOrder | null | undefined,
): number {
  if (!order) return 0;
  const candidates: number[] = [];

  for (const payment of Array.isArray(order.payments) ? order.payments : []) {
    const paymentAuth = positiveMinorUnits(payment?.authorised_amount);
    if (paymentAuth > 0) candidates.push(paymentAuth);
  }

  for (const increment of Array.isArray(order.incremental_authorisations)
    ? order.incremental_authorisations
    : []) {
    if (!isRevolutAuthorisedState(increment?.state)) continue;
    const incrementTotal = positiveMinorUnits(
      increment?.new_amount ?? increment?.amount,
    );
    if (incrementTotal > 0) candidates.push(incrementTotal);
  }

  const orderAuth = positiveMinorUnits(order.authorised_amount);
  if (orderAuth > 0) candidates.push(orderAuth);

  if (isRevolutAuthorisedState(order.state)) {
    const rootNew = positiveMinorUnits(order.new_amount);
    if (rootNew > 0) candidates.push(rootNew);
    const orderAmount = positiveMinorUnits(order.amount);
    if (orderAmount > 0) candidates.push(orderAmount);
  }

  if (candidates.length === 0) return 0;
  return Math.max(...candidates);
}

export type IncrementCoverageClass =
  | "confirmed"
  | "processing"
  | "insufficient"
  | "unknown";

/**
 * Non-terminal / unsettled increment states. Never count these as confirmed
 * payment coverage — MK-260915-002: AUTHORISED order + processing increment was
 * treated as confirmed, modification applied, then issuer declined the delta.
 */
export function isUnsettledIncrementState(state: unknown): boolean {
  const s = String(state ?? "").toLowerCase();
  return (
    s === "processing"
    || s === "pending"
    || s === "initiated"
    || s === "requested"
    || s === "unknown"
    || s === ""
  );
}

/**
 * Classify whether a retrieved/POST order covers the requested increment target.
 *
 * Confirmed only when provider-authoritative authorised TOTAL covers the target
 * (payments[].authorised_amount and/or incremental_authorisations in an
 * authorised state via revolutProviderAuthorisedTotalPence).
 *
 * Processing / pending / initiated / requested / unknown increment states
 * NEVER count as confirmed — even if order.state is AUTHORISED and new_amount
 * covers the target (MK-260915-002 supersedes MK-260815-020 for coverage).
 */
export function classifyIncrementCoverage(
  order: RevolutOrder | null | undefined,
  targetTotalPence: number,
): { class: IncrementCoverageClass; authorisedTotalPence: number } {
  const target = Math.round(Number(targetTotalPence));
  const authorisedTotalPence = revolutProviderAuthorisedTotalPence(order);
  if (!order) return { class: "unknown", authorisedTotalPence: 0 };

  const state = String(order.state ?? "").toUpperCase();
  const increments = Array.isArray(order.incremental_authorisations)
    ? order.incremental_authorisations
    : [];
  const incrementAuthorisedCovering = increments.some((increment) => {
    const amount = positiveMinorUnits(increment?.new_amount ?? increment?.amount);
    return isRevolutAuthorisedState(increment?.state) && amount >= target;
  });
  const incrementUnsettled = increments.some((increment) => {
    const s = String(increment?.state ?? "").toLowerCase();
    if (s === "declined" || s === "failed") return false;
    if (isRevolutAuthorisedState(increment?.state)) return false;
    return (
      isUnsettledIncrementState(increment?.state)
      || s === "processing"
      || s === "pending"
      || s === "initiated"
      || s === "requested"
    );
  });
  const hasUnsettledCoveringIncrement = increments.some((increment) => {
    const amount = positiveMinorUnits(increment?.new_amount ?? increment?.amount);
    if (amount < target) return false;
    const s = String(increment?.state ?? "").toLowerCase();
    return (
      s === "processing"
      || s === "pending"
      || s === "initiated"
      || s === "requested"
    );
  });
  const incrementDeclined = increments.some((increment) => {
    const s = String(increment?.state ?? "").toLowerCase();
    return s === "declined" || s === "failed";
  });
  const paymentCovering = (Array.isArray(order.payments) ? order.payments : [])
    .some((payment) => positiveMinorUnits(payment?.authorised_amount) >= target);

  // Unsettled covering increment or order-level processing → never confirmed.
  if (hasUnsettledCoveringIncrement || state === "PROCESSING" || state === "PENDING") {
    return { class: "processing", authorisedTotalPence };
  }

  if (incrementUnsettled && authorisedTotalPence < target) {
    return { class: "processing", authorisedTotalPence };
  }

  if (
    authorisedTotalPence >= target
    && (
      isRevolutAuthorisedState(state)
      || incrementAuthorisedCovering
      || paymentCovering
    )
  ) {
    return { class: "confirmed", authorisedTotalPence };
  }

  if (
    authorisedTotalPence < target
    && !incrementUnsettled
    && state !== "PROCESSING"
    && state !== "PENDING"
    && (isRevolutAuthorisedState(state) || incrementDeclined)
  ) {
    return { class: "insufficient", authorisedTotalPence };
  }

  return { class: "unknown", authorisedTotalPence };
}

export type RevolutIncrementOutcomeClass =
  | "confirmed"
  | "processing"
  | "declined"
  | "unsupported"
  | "customer_action_required"
  | "retryable"
  | "terminal"
  | "unknown";

export type IncrementRevolutOrderAuthorisationResult =
  | {
    ok: true;
    outcome: "confirmed" | "processing";
    order: RevolutOrder;
    previousAuthorisedPence: number;
    requestedTargetTotalPence: number;
    providerConfirmedTotalPence: number;
    apiVersion: string;
  }
  | {
    ok: false;
    outcome: Exclude<RevolutIncrementOutcomeClass, "confirmed" | "processing">;
    order: RevolutOrder | null;
    previousAuthorisedPence: number;
    requestedTargetTotalPence: number;
    providerConfirmedTotalPence: number;
    httpStatus: number | null;
    errorCode: string | null;
    message: string;
    apiVersion: string;
  };

/**
 * Same-order incremental authorisation.
 *
 * Revolut contract (Merchant API 2026-04-20+):
 * POST /orders/{order_id}/increment-authorisation
 * body.amount = NEW TOTAL authorised amount (minor units), NOT the delta.
 *
 * Prerequisites (caller must verify eligibility first):
 * - capture_mode = manual
 * - authorisation_type = pre_authorisation
 * - state = authorised
 * - card payment method
 *
 * Never creates a new order. HTTP 200 alone is not success — provider-confirmed
 * authorised total must cover the requested target (or state=processing).
 */
export async function incrementRevolutOrderAuthorisation(args: {
  environment: ProviderEnvironment;
  secretKey: string;
  orderId: string;
  /** New cumulative authorised total in minor units (not the increase delta). */
  targetTotalAuthorisedPence: number;
  currency?: string;
  /** Optional merchant reference for the increment operation. */
  reference?: string;
  /** Previous provider-confirmed total used for response validation. */
  previousAuthorisedPence?: number;
}): Promise<IncrementRevolutOrderAuthorisationResult> {
  const apiVersion = REVOLUT_INCREMENT_API_VERSION;
  const orderId = String(args.orderId ?? "").trim();
  const target = Math.round(Number(args.targetTotalAuthorisedPence));
  const previous = Math.max(0, Math.round(Number(args.previousAuthorisedPence ?? 0)));

  if (!orderId) {
    return {
      ok: false,
      outcome: "terminal",
      order: null,
      previousAuthorisedPence: previous,
      requestedTargetTotalPence: target,
      providerConfirmedTotalPence: previous,
      httpStatus: null,
      errorCode: "missing_order_id",
      message: "Missing Revolut order id for increment.",
      apiVersion,
    };
  }
  if (!Number.isFinite(target) || target < 1) {
    return {
      ok: false,
      outcome: "terminal",
      order: null,
      previousAuthorisedPence: previous,
      requestedTargetTotalPence: target,
      providerConfirmedTotalPence: previous,
      httpStatus: null,
      errorCode: "invalid_target_total",
      message: "Increment target total must be a positive integer (minor units).",
      apiVersion,
    };
  }
  if (previous > 0 && target < previous) {
    return {
      ok: false,
      outcome: "terminal",
      order: null,
      previousAuthorisedPence: previous,
      requestedTargetTotalPence: target,
      providerConfirmedTotalPence: previous,
      httpStatus: null,
      errorCode: "target_below_current",
      message: "Increment target cannot be below the current authorised total.",
      apiVersion,
    };
  }

  const body: Record<string, unknown> = { amount: target };
  if (args.reference) body.reference = String(args.reference).slice(0, 100);

  try {
    const order = await revolutMerchantRequest<RevolutOrder>(
      args.environment,
      args.secretKey,
      `/orders/${orderId}/increment-authorisation`,
      { method: "POST", body: JSON.stringify(body) },
      apiVersion,
    );

    const coverage = classifyIncrementCoverage(order, target);
    const confirmed = coverage.authorisedTotalPence;
    const state = String(order.state ?? "").toUpperCase();

    if (coverage.class === "confirmed") {
      return {
        ok: true,
        outcome: "confirmed",
        order,
        previousAuthorisedPence: previous,
        requestedTargetTotalPence: target,
        providerConfirmedTotalPence: confirmed,
        apiVersion,
      };
    }

    if (coverage.class === "processing" || state === "PROCESSING" || state === "PENDING") {
      return {
        ok: true,
        outcome: "processing",
        order,
        previousAuthorisedPence: previous,
        requestedTargetTotalPence: target,
        providerConfirmedTotalPence: confirmed > 0 ? confirmed : previous,
        apiVersion,
      };
    }

    // HTTP 200 but authorised total is not yet unambiguous — retrieve required.
    return {
      ok: false,
      outcome: "unknown",
      order,
      previousAuthorisedPence: previous,
      requestedTargetTotalPence: target,
      providerConfirmedTotalPence: confirmed,
      httpStatus: 200,
      errorCode: "authorised_total_not_increased",
      message:
        "Increment response did not confirm the requested authorised total; retrieve required.",
      apiVersion,
    };
  } catch (err) {
    const apiErr = err as RevolutApiError;
    const status = typeof apiErr?.status === "number" ? apiErr.status : null;
    const bodyObj = apiErr?.body && typeof apiErr.body === "object"
      ? apiErr.body as Record<string, unknown>
      : null;
    const code = bodyObj
      ? String(bodyObj.code ?? bodyObj.error_code ?? bodyObj.type ?? "") || null
      : null;
    const msg = String(apiErr?.message ?? "Revolut increment failed");
    const lower = `${msg} ${code ?? ""}`.toLowerCase();

    let outcome: Exclude<RevolutIncrementOutcomeClass, "confirmed" | "processing"> =
      "retryable";
    if (status === 401 || status === 403) outcome = "terminal";
    else if (status === 404) outcome = "terminal";
    else if (status === 409 || status === 422) {
      if (
        /unsupport|not.?support|authorisation_type|capture_mode|pre_authorisation/i
          .test(lower)
      ) {
        outcome = "unsupported";
      } else if (/declin|insufficient|do.?not.?honou|do.?not.?honor/i.test(lower)) {
        outcome = "declined";
      } else if (/3ds|challenge|authenticat|action.?required|sca/i.test(lower)) {
        outcome = "customer_action_required";
      } else {
        outcome = "terminal";
      }
    } else if (status === 400) {
      if (/unsupport|not.?support|authorisation_type|capture_mode/i.test(lower)) {
        outcome = "unsupported";
      } else if (/declin/i.test(lower)) {
        outcome = "declined";
      } else {
        outcome = "terminal";
      }
    } else if (status == null || status === 0 || status >= 500 || status === 429) {
      outcome = "retryable";
    } else {
      outcome = "unknown";
    }

    return {
      ok: false,
      outcome,
      order: null,
      previousAuthorisedPence: previous,
      requestedTargetTotalPence: target,
      providerConfirmedTotalPence: previous,
      httpStatus: status,
      errorCode: code,
      message: msg,
      apiVersion,
    };
  }
}

/** Cancel an authorised-but-uncaptured order (releases customer hold). */
export async function cancelRevolutOrder(
  environment: ProviderEnvironment,
  secretKey: string,
  orderId: string,
): Promise<RevolutOrder> {
  return await revolutMerchantRequest<RevolutOrder>(
    environment,
    secretKey,
    `/orders/${orderId}/cancel`,
    { method: "POST", body: "{}" },
  );
}

/** Refund all or part of a captured order. */
export async function refundRevolutOrder(
  environment: ProviderEnvironment,
  secretKey: string,
  orderId: string,
  amountMinor?: number,
  reason?: string,
  currency: string = "GBP",
): Promise<{ id?: string; state?: string }> {
  const body: Record<string, unknown> = {
    currency: currency.toUpperCase(),
  };
  if (amountMinor != null) body.amount = amountMinor;
  if (reason) body.reason = reason.slice(0, 200);
  return await revolutMerchantRequest(
    environment,
    secretKey,
    `/orders/${orderId}/refund`,
    { method: "POST", body: JSON.stringify(body) },
  );
}

export function normalizeRevolutMerchantSecret(raw: string): string {
  let key = raw.trim();
  if (/^bearer\s+/i.test(key)) {
    key = key.replace(/^bearer\s+/i, "").trim();
  }
  return key;
}

/** Revolut Merchant secrets are server-side `sk_…` keys — never public checkout keys. */
export function validateRevolutMerchantSecret(
  secretKey: string | null | undefined,
  publishableKey?: string | null,
): { ok: true; normalized: string } | { ok: false; message: string } {
  const normalized = normalizeRevolutMerchantSecret(secretKey ?? "");
  if (!normalized) {
    return {
      ok: false,
      message:
        "Revolut Production API Secret key is missing. Save the `sk_…` key from Merchant API → Secret key (not the Public key).",
    };
  }
  if (/^pk_/i.test(normalized)) {
    return {
      ok: false,
      message:
        "The Secret key field contains a Public key (`pk_…`). Swap them: Public key → API key field, Secret key (`sk_…`) → Secret key field.",
    };
  }
  if (!/^sk_/i.test(normalized)) {
    const publishableLooksSecret = publishableKey &&
      /^sk_/i.test(normalizeRevolutMerchantSecret(publishableKey));
    if (publishableLooksSecret) {
      return {
        ok: false,
        message:
          "Keys appear swapped: the `sk_…` value is in the Public/API key field. Move Production API Secret key (`sk_…`) to Secret key.",
      };
    }
    return {
      ok: false,
      message:
        "Revolut Secret key must start with `sk_`. Use Production API Secret key from Revolut Business → Merchant API (not the Public key).",
    };
  }
  return { ok: true, normalized };
}

/**
 * Read the active Revolut secret key + environment from canonical edge env.
 */
export function getRevolutMerchantConfig(): {
  secretKey: string;
  environment: ProviderEnvironment;
} {
  const key = Deno.env.get("REVOLUT_MERCHANT_SECRET_KEY");
  if (!key) throw new Error("Revolut merchant secret key is not configured (REVOLUT_MERCHANT_SECRET_KEY)");
  const environment: ProviderEnvironment = key.startsWith("sk_sandbox") || key.startsWith("sk_test")
    ? "test"
    : "live";
  return { secretKey: key, environment };
}

/**
 * Prefer vault live secret_key (matches pk_ from get-revolut-checkout-client-config).
 * Falls back to REVOLUT_MERCHANT_SECRET_KEY env when vault is empty.
 */
export async function getRevolutMerchantConfigFromVault(
  supabase: SupabaseClient,
): Promise<{ secretKey: string; environment: ProviderEnvironment }> {
  const { data } = await supabase
    .from("payment_provider_vault")
    .select("secret_value")
    .eq("provider", "revolut")
    .eq("environment", "live")
    .eq("secret_name", "secret_key")
    .maybeSingle();

  const validation = validateRevolutMerchantSecret(data?.secret_value as string | undefined);
  if (validation.ok) {
    return { secretKey: validation.normalized, environment: "live" };
  }

  return getRevolutMerchantConfig();
}

/** Map a Revolut order state to our internal trips.payment_status vocabulary. */
export function mapRevolutStateToPaymentStatus(
  state: string | undefined,
): "authorized" | "captured" | "canceled" | "failed" | "refunded" | null {
  switch ((state ?? "").toUpperCase()) {
    case "AUTHORISED":
    case "PROCESSING":
      return "authorized";
    case "COMPLETED":
      return "captured";
    case "CANCELLED":
      return "canceled";
    case "FAILED":
      return "failed";
    case "REFUNDED":
      return "refunded";
    default:
      return null;
  }
}
