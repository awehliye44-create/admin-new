/**
 * Bug #37 — production Google Pay pass-path lock (2026-11-30).
 *
 * Live pass after: compact UK postcode spacing, scoped Merchant API
 * 2026-04-20 for GP pay, no invented 000000, no "unknown"/okhttp browser
 * env pollution, token passed verbatim.
 *
 * If these fail, fix the code — never delete or soften the lock.
 */
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  isPlausibleGooglePayClientIp,
  normalizeGooglePayPostcodeForRevolut,
  resolveGooglePayBrowserUserAgent,
  REVOLUT_GOOGLE_PAY_API_VERSION,
} from "../../_shared/revolutOrders.ts";
import {
  normalizeGooglePayPostcodeForRevolut as normalizeBillingPostcode,
  resolveGooglePayBillingContract,
} from "./googlePayBillingContract.ts";

const ROOT = new URL("../../../../", import.meta.url).pathname;

async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(`${ROOT}${rel}`);
}

Deno.test("pass-path: REVOLUT_GOOGLE_PAY_API_VERSION stays 2026-04-20 and is wired into pay", async () => {
  assertEquals(REVOLUT_GOOGLE_PAY_API_VERSION, "2026-04-20");
  const src = await read("supabase/functions/_shared/revolutOrders.ts");
  assert(src.includes("REVOLUT_GOOGLE_PAY_API_VERSION"));
  assert(
    /revolutMerchantRequest<RevolutOrderPayment>\([\s\S]*REVOLUT_GOOGLE_PAY_API_VERSION\s*,?\s*\)/
      .test(src) ||
      /REVOLUT_GOOGLE_PAY_API_VERSION,\s*\)/.test(src) ||
      src.includes("REVOLUT_GOOGLE_PAY_API_VERSION,"),
  );
  // Must not silently fall back to inventing a postcode.
  assert(!/postcode\s*=\s*[^;\n]*\|\|\s*"000000"/.test(src));
  // Encrypted token must stay a string — never JSON.parse before Pay-for-order.
  assert(!/JSON\.parse\(\s*(?:p\.)?googlePayToken/.test(src));
  assert(!/JSON\.parse\(\s*token\s*\)/.test(src));
});

Deno.test("pass-path: compact UK Wallet postcodes space to success-era shape", () => {
  assertEquals(normalizeGooglePayPostcodeForRevolut("MK44PY", "GB"), "MK4 4PY");
  assertEquals(normalizeGooglePayPostcodeForRevolut("mk4 4py", "GB"), "MK4 4PY");
  assertEquals(normalizeGooglePayPostcodeForRevolut("SW1A1AA", "GB"), "SW1A 1AA");
  assertEquals(normalizeGooglePayPostcodeForRevolut("EC1A1BB", "GB"), "EC1A 1BB");
  // Already spaced stays stable.
  assertEquals(normalizeGooglePayPostcodeForRevolut("MK4 4PY", "GB"), "MK4 4PY");
  // Non-GB unchanged.
  assertEquals(normalizeGooglePayPostcodeForRevolut("94043", "US"), "94043");
  // Never invent.
  assertEquals(normalizeGooglePayPostcodeForRevolut("", "GB"), "");
});

Deno.test("pass-path: billing contract applies the same UK spacing", () => {
  assertEquals(normalizeBillingPostcode("MK44PY", "GB"), "MK4 4PY");
  const out = resolveGooglePayBillingContract({
    street_line_1: "Flat 7 204 Priestley Drive",
    city: "Milton Keynes",
    postcode: "MK44PY",
    country_code: "GB",
  });
  assertEquals(out.ok, true);
  if (out.ok) {
    assertEquals(out.billing.postcode, "MK4 4PY");
    assertEquals(out.billing.country_code, "GB");
  }
});

Deno.test("pass-path: browser env never forwards unknown IP or okhttp UA", () => {
  assertEquals(isPlausibleGooglePayClientIp("unknown"), false);
  assertEquals(isPlausibleGooglePayClientIp(""), false);
  assertEquals(isPlausibleGooglePayClientIp("148.252.157.131"), true);
  assertEquals(resolveGooglePayBrowserUserAgent("okhttp/4.12.0"), "ONECAB-Customer-Android");
  assertEquals(resolveGooglePayBrowserUserAgent(""), "ONECAB-Customer-Android");
  assertEquals(
    resolveGooglePayBrowserUserAgent("ONECAB-Customer-Android"),
    "ONECAB-Customer-Android",
  );
});

Deno.test("pass-path: native gateway stays revolut + order token; merchantId present", async () => {
  // Customer native lives in the sibling repo — lock the admin-new contract comments
  // and that submit never re-mints PaymentDataRequest fields.
  const submit = await read("supabase/functions/submit-revolut-google-pay/index.ts");
  assert(submit.includes("payRevolutOrderWithGooglePay"));
  assert(submit.includes("gateway_merchant_id_sha256") || submit.includes("gatewayMerchantIdSha256"));
  assert(!/PAYMENT_GATEWAY/.test(submit));
  assert(!/tokenizationSpecification/.test(submit));
});
