#!/usr/bin/env bash
# Permanent gate: create-preauth live bundle MUST include the Google Pay
# attempt-binding contract via a static `_shared` import.
#
# Failure mode this catches (Bug #37 regression):
#   GOOGLE_PAY_ATTEMPT_BIND_FAILED / google_pay_attempt_bind_threw
# when revolutPreauth.ts references the contract but the deploy packager
# omitted the file (dynamic import or sibling-function path).
#
# Usage:
#   scripts/verify-google-pay-preauth-bundle.sh
#   SUPABASE_PROJECT_REF=… scripts/verify-google-pay-preauth-bundle.sh
#
# Exit 0 only when the downloaded live create-preauth tree contains
# `_shared/googlePayPaymentAttemptContract.ts` and revolutPreauth statically
# imports it (no dynamic import / no sibling path).
set -euo pipefail

PROJECT_REF="${SUPABASE_PROJECT_REF:-thazislrdkjpvvghtvzo}"
SLUG="create-preauth-payment-intent"
CONTRACT_REL="_shared/googlePayPaymentAttemptContract.ts"
STATIC_IMPORT='import { buildGooglePayAttemptSnapshot } from "./googlePayPaymentAttemptContract.ts";'

resolve_access_token() {
  if [[ -n "${SUPABASE_ACCESS_TOKEN:-}" ]]; then
    return 0
  fi
  if [[ -f "${HOME}/.supabase/access-token" ]]; then
    local file_tok
    file_tok="$(tr -d '[:space:]' <"${HOME}/.supabase/access-token" 2>/dev/null || true)"
    if [[ -n "$file_tok" ]]; then
      export SUPABASE_ACCESS_TOKEN="$file_tok"
      return 0
    fi
  fi
  return 1
}

fail() {
  echo "GPAY_PREAUTH_BUNDLE_FAIL: $*" >&2
  exit 1
}

pass() { echo "GPAY_PREAUTH_BUNDLE_OK: $*"; }

command -v supabase >/dev/null || fail "supabase CLI not on PATH"
command -v rg >/dev/null || fail "rg not on PATH"
resolve_access_token || fail "SUPABASE_ACCESS_TOKEN unavailable"

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

(
  cd "$TMP"
  supabase functions download "$SLUG" --project-ref "$PROJECT_REF" \
    >"$TMP/dl.out" 2>"$TMP/dl.err"
) || fail "could not download live $SLUG ($(head -3 "$TMP/dl.err" | tr '\n' ' '))"

PREAUTH="$(find "$TMP" -type f -path '*/_shared/revolutPreauth.ts' | head -1)"
CONTRACT="$(find "$TMP" -type f -path '*/_shared/googlePayPaymentAttemptContract.ts' | head -1)"

[[ -n "$PREAUTH" && -f "$PREAUTH" ]] || fail "live bundle missing _shared/revolutPreauth.ts"
[[ -n "$CONTRACT" && -f "$CONTRACT" ]] || fail "live bundle missing $CONTRACT_REL (Wallet sheet will never open)"

rg -F -q -- "$STATIC_IMPORT" "$PREAUTH" \
  || fail "revolutPreauth.ts missing static import of googlePayPaymentAttemptContract"

if rg -n -F -- 'import(' "$PREAUTH" | rg -q 'googlePayPaymentAttemptContract'; then
  fail "revolutPreauth.ts still dynamically imports the attempt contract"
fi

if rg -F -q -- 'submit-revolut-google-pay/lib/googlePayPaymentAttemptContract' "$PREAUTH"; then
  fail "revolutPreauth.ts imports attempt contract from sibling submit function"
fi

rg -F -q -- 'buildGooglePayAttemptSnapshot' "$CONTRACT" \
  || fail "contract file present but missing buildGooglePayAttemptSnapshot"
rg -F -q -- 'verifyGooglePayAttemptBinding' "$CONTRACT" \
  || fail "contract file present but missing verifyGooglePayAttemptBinding"

pass "live $SLUG includes $CONTRACT_REL with static import on $PROJECT_REF"
