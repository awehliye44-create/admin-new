/**
 * Google Pay attempt binding must ship with every create-preauth deploy.
 *
 * create-preauth loads the contract via `_shared/revolutPreauth.ts`. A sibling
 * path under submit-revolut-google-pay/lib is missing from plain
 * `supabase functions deploy create-preauth-payment-intent` bundles and
 * returns GOOGLE_PAY_ATTEMPT_BIND_FAILED (Module not found) before the Wallet
 * sheet can open.
 *
 * If this fails, fix the import — never delete or soften the lock.
 */
import {
  assert,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const ROOT = new URL("../../../", import.meta.url).pathname;

async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(`${ROOT}${rel}`);
}

Deno.test("googlePayPaymentAttemptContract SSOT lives in _shared", async () => {
  const shared = await read(
    "supabase/functions/_shared/googlePayPaymentAttemptContract.ts",
  );
  assertStringIncludes(shared, "buildGooglePayAttemptSnapshot");
  assertStringIncludes(shared, "verifyGooglePayAttemptBinding");
  assertStringIncludes(shared, "order_token_sha256");
});

Deno.test("revolutPreauth binds attempts from _shared, not a sibling function path", async () => {
  const preauth = await read("supabase/functions/_shared/revolutPreauth.ts");
  assertStringIncludes(
    preauth,
    'import(\n          "./googlePayPaymentAttemptContract.ts"\n        )',
  );
  assert(
    !preauth.includes("submit-revolut-google-pay/lib/googlePayPaymentAttemptContract"),
    "create-preauth must not import the attempt contract from the sibling submit function",
  );
});

Deno.test("submit-revolut-google-pay re-exports the _shared attempt contract", async () => {
  const shim = await read(
    "supabase/functions/submit-revolut-google-pay/lib/googlePayPaymentAttemptContract.ts",
  );
  assertStringIncludes(
    shim,
    'export * from "../../_shared/googlePayPaymentAttemptContract.ts"',
  );
});
