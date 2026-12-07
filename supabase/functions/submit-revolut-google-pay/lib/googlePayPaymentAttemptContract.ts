/**
 * Re-export — SSOT lives in `_shared` because create-preauth (via
 * revolutPreauth) and submit-revolut-google-pay both need it.
 * Sibling-function imports are missing from plain create-preauth deploys
 * (GOOGLE_PAY_ATTEMPT_BIND_FAILED / Module not found).
 */
export * from "../../_shared/googlePayPaymentAttemptContract.ts";
