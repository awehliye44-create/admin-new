# Internal security incident record — unauthenticated Edge functions `diag` and `wa-book-token`

Record id: SEC-2026-12-07-01 · Status: **contained, assessment open with controller** · Prepared 2026-12-07 11:20 UTC
Restricted access. Contains no tokens, signing material, phone numbers or personal data.

Supporting evidence (git): `docs/edge_retirements/2026-12-07_diag/`, `docs/edge_retirements/2026-12-07_wa-book-token/`,
`ops_edge_publish_log` ids 4 (diag) and 6 (wa-book-token), `ops_edge_function_inventory` snapshots referenced there.

## 1. Summary

Two Supabase Edge functions in production project `thazislrdkjpvvghtvzo` were deployed with `verify_jwt=false`,
had no source in the canonical repository, no consumer in any ONECAB application, and were reachable by anyone who knew
the URL. Both were retired on 2026-12-07 through the controlled retirement procedure. No evidence of unauthorised use
exists in the available logs, but the provider retains function logs for **7 days only**, so access before 2026-11-30
cannot be established or excluded.

| | `diag` | `wa-book-token` |
|---|---|---|
| Function id | `8dec9e1b-668f-48a0-8417-78fe55d3c9c2` | `a8b2c782-bdcb-43a1-8da3-257a61b90cc2` |
| Deployed (first) | 2026-07-20 15:40 UTC | 2026-09-15 04:54 UTC (v84; same-day iterations) |
| Last changed | 2026-09-16 22:38 UTC (v203) | 2026-09-15 04:54 UTC |
| Removed from git | 2026-09-24 (`1d4dfc778`) — stayed deployed | never in git |
| Retired (deleted) | 2026-12-07 10:29 UTC | 2026-12-07 10:53 UTC |
| **Exposure period** | **140 days** (2026-07-20 → 2026-12-07) | **83 days** (2026-09-15 → 2026-12-07) |
| Auth | none (`verify_jwt=false`, no in-code check) | none |
| Pre-retirement probe | HTTP 200, 6 630 bytes | HTTP 200, 291 bytes |
| Post-retirement | API 404; GET/POST/OPTIONS 404 | API 404; GET/POST 404 |
| Source checksum (manifest) | `d4859e38…` (`index.ts` `a519796b…`) | `index.ts` `e9bc4b86d3e86999672e85ba2fa3b6e30e38b501366e2dfb140a10e12a111e36` |

## 2. What was exposed

### 2.1 `diag` — read access to operational rows
Service-role read of the 10 most recent rows of `ride_offers` (id, trip_id, driver_id, status, expires_at, created_at),
`trips` (id, status, dispatch_status, driver_id, confirmed_driver_id, created_at) and `drivers`
(id, user_id, is_online, approval_status, driver_status). No names, phone numbers, addresses, emails, payment or
location coordinates. Identifiers are UUIDs — **pseudonymous personal data** (they relate to identifiable drivers and
customers inside ONECAB systems) plus live operational state (which drivers are online / approved). Repeated polling
could have built a timeline of driver activity.

### 2.2 `wa-book-token` — token-minting oracle
Returned a validly signed WhatsApp **`book` continuation token** for any caller-supplied `wa_id` (10–15 digits; a
default ONECAB test number otherwise), signed with the production signing material, TTL 7 200 s, and the matching
`onecab.net/whatsapp-booking?wa=…` URL. It read **no** database rows and returned **no** personal data itself.

What a forged `book` token could do (all consumers audited at HEAD `6077e62a`):

| Consumer | Check | Effect of forged token | Residual after retirement |
|---|---|---|---|
| `guest-trip-status`, `guest-trip-action`, `guest-trip-realtime-session` (token without trip id) | look up `payment_sessions` whose stored `booking_snapshot.continuation_token` **equals the presented token**, then `wa_id` match | **none** — a forged token is never stored in any session, so no existing booking could be read, tracked, edited or cancelled; `allowExpired` for `book` tokens is bounded by this exact-match capability binding | none |
| `create-guest-payment-intent` | signed `book` token ⇒ `phoneVerified=true` ⇒ permitted to book under an **existing registered customer whose phone equals the token's `wa_id`** (guard introduced 2026-11-21 `524380533`; typed numbers are refused) | attacker could create a guest booking **attributed to a victim's customer account** (trip appears in victim history; WhatsApp booking messages sent to the victim's number; payment is a fresh Revolut order paid by the attacker — no saved card charged, no victim funds at risk) | tokens are checked for expiry here (no `allowExpired`): every token minted by the oracle **expired by 2026-12-07 12:53 UTC** |
| `whatsapp-booking-out-of-area-notify` | signed `book` token + client `OUTSIDE_AREA` claim (+ coverage re-check when coordinates present) | one templated WhatsApp message to the token's `wa_id` (nuisance / phishing-adjacent), deduped per `wa_id` | same 2 h natural expiry |

Before 2026-11-21 the typed-phone path already allowed booking under existing accounts, so the oracle added no
capability in 2026-09-15 → 2026-11-21; the **material exposure window for the account-attribution vector is
2026-11-21 → 2026-12-07 (16 days)**.

## 3. Access evidence

- Provider function logs: 0 invocations of either function in the 7-day retention window (2026-11-30 → retirement)
  other than operator probes on 2026-12-07. **Retention is 7 days; nothing earlier is available** from Supabase
  analytics for this project, and the functions wrote no application-side audit rows.
- Database corroboration for `wa-book-token` (read-only, bounded):
  - WhatsApp-sourced payment sessions 2026-09-15 → now: 33 (Sep 19, Oct 4, Nov 10, Dec 0).
  - Since the 2026-11-21 guard: **1** session — created a *new* guest account (not an existing customer), `wa_id`
    equals the account's phone, no trip. **No booking under a pre-existing account occurred in the material window.**
  - `whatsapp_conversations`: 9 rows, all with inbound messages from the user (genuine conversations); none marked by
    the out-of-area notifier. No evidence of unsolicited messages.
- `diag`: no corroborating application data exists (pure read).

Conclusion: **unauthorised access is unproven and unprovable for ~133 of 140 days (diag) and ~76 of 83 days
(wa-book-token).** The record must not be closed as "no access occurred".

## 4. Potentially affected individuals

- `diag`: drivers (18 driver rows exist; the function exposed the 10 most recently updated at each call) and the
  customers behind the 10 most recent trips/offers — pseudonymous ids and status only.
- `wa-book-token`: registered customers whose mobile number an attacker already knew (needed as input); the database
  shows no such booking in the material window. WhatsApp recipients of nuisance messages: none observed.

## 5. Containment (complete)

1. Both functions deleted via `scripts/retire-edge-function.sh` after evidence capture (source, metadata, checksums,
   pre/post probes, inventory snapshots, publish-log rows).
2. Inventory `retired` entries; `scripts/publish-edge-functions.sh` refuses retired slugs (gate 2) — ordinary
   publication cannot restore them; lock test `edgePublishControlLock.test.ts` asserts `unmanaged_deployed` is empty.
3. All other unmanaged functions resolved the same day (3 imported with live consumers, 6 retired).
4. Forged `book` tokens: natural expiry ≤ 2 h after minting for the two consumers that trust signatures alone; the
   three session consumers were never reachable with forged tokens. **No secret rotation performed** (would have
   invalidated legitimate customer links and WhatsApp webhook verification for no additional benefit).

## 5a. Containment verification after 12:53 UTC (performed 2026-12-07 12:21–12:35 UTC)

Directive 11:44 §4: containment is **not** asserted from endpoint removal or elapsed lifetime alone. Evidence:

| Check | Result |
|---|---|
| Retired artifact TTL | `wa-book-token` v84 source (`docs/edge_retirements/2026-12-07_wa-book-token/source`, sha256 `e9bc4b86…`) hard-codes `exp = now + 7200`; no caller-controlled TTL, no `track` purpose. Last possible mint ≤ 10:53:51 UTC (publish-log `retired` row) ⇒ every oracle token expired ≤ **12:53:51 UTC**. |
| Endpoint | Management API inventory 12:21 UTC: `wa-book-token` absent (327 live, 0 unmanaged); publisher gate 2 refuses the retired slug. |
| Invocations of the retired slug, 10:28 → 12:35 UTC (provider logs, `function_id a8b2c782…`) | 2 × HTTP 200 — the operator probes at 10:40 (dry run) and 10:50 (retire `probe_pre`). No third-party invocation after awareness. |
| Consumers that could still accept a signed legacy token | Enumerated by source on `main` `99a94503`: `create-guest-payment-intent`, `whatsapp-booking-out-of-area-notify` (strict expiry — `exp <= now` ⇒ reject; verified in `whatsappContinuationToken.ts:111`), `guest-trip-status`, `guest-trip-action`, `guest-trip-realtime-session` (strict first, then `allowExpired` **only for `purpose=book` and only when the token string equals the stored `payment_sessions.booking_snapshot.continuation_token` for that `wa_id`**). No other Edge function, web page or native app verifies these tokens (web only forwards `continuation_token`). Live artifacts of all five consumers are v105/v92/v18/v126/v34 from the 06:55 UTC bulk deploy — same code as `main`. |
| Could an oracle token still open a session via `allowExpired`? | Only if an attacker had used it to create a session **before** 10:53 (that token would then be their own session's stored token — self-access only). Production: payment sessions created since awareness 10:28 UTC = **0**; sessions with a stored token on a pre-existing customer account since 10:28 = **0**; guest/web/WhatsApp trips created since 10:28 = **0**. Since 2026-11-21 (phoneVerified path live): 1 session, new guest, no trip. |
| Invocations of all consumers since awareness | `create-guest-payment-intent`, `whatsapp-booking-out-of-area-notify`, `guest-trip-*`, `whatsapp-webhook`: **0** requests 10:28 → 12:35 UTC (only the cron sweeps `whatsapp-session-expire` 116 × 200, `whatsapp-inbound-retry-sweep` 58 × 200). |
| Signing material | Unchanged; legacy tokens minted by the genuine webhook remain verifiable until the v2 cutover (PR #153). This does not extend the oracle exposure: no new oracle tokens can be minted, all existing ones are expired for strict consumers, and session consumers bind to stored tokens. |

Conclusion: the oracle path is contained — no token minted by the retired endpoint can be accepted by any
consumer after 12:53:51 UTC except as a key to the holder's own pre-existing session, and no such session exists.
Residual R2–R4 (shared signing material, no revocation, signature-as-verification) are addressed by PR #153 and remain
open until it is reviewed and deployed. R1 (7-day log retention) is unchanged: the period 2026-09-15 → 2026-11-30 cannot
be reconstructed.

## 6. Residual risks

- R1 Unknown historical access (retention). Accept and record.
- R2 Signing material = `WHATSAPP_WEBHOOK_VERIFY_TOKEN:WHATSAPP_PHONE_NUMBER_ID`. The verify token is the Meta webhook
  challenge secret (shared purpose) and the phone-number id is a semi-public identifier; if the verify token is missing
  the code degrades to signing with the phone-number id alone (`whatsappWorkflow.ts:433`). Both secrets are set in
  production (since 2026-08-18).
- R3 Stateless HMAC tokens: no key id, no `jti`, no revocation list — tokens cannot be invalidated selectively; only
  expiry (7 200 s book / 3 600–21 600 s track) or whole-key rotation.
- R4 `phoneVerified` is inferred from signature validity alone, not from an issuance record.

## 7. Recommended preventive controls (proposals — not implemented; `create-guest-payment-intent` is a financial path)

1. **Signing-key separation** (no disruption): new secret `WHATSAPP_CONTINUATION_SIGNING_KEY` (≥32 random bytes);
   tokens gain a key-id prefix (`k2.`); verification accepts `k2` and legacy material in parallel for 24 h (longest
   legacy TTL is 6 h), then legacy is dropped. Webhook verification keeps its own token. Zero customer-visible impact.
2. **Issuance binding**: `phoneVerified=true` only when the `wa_id`'s `whatsapp_conversations.booking_session_started_at`
   is within the token TTL (token was actually sent to that WhatsApp account) — closes R4 even with a leaked key.
3. **Selective invalidation**: add `issued_at` to the payload and a per-`wa_id` `tokens_not_before` column; lets
   support invalidate one customer's links without rotation (R3).
4. **Platform**: `verify_jwt=false` functions must carry an in-code auth gate or be on an explicit public allow-list
   checked by `edgePublishControlLock`; add `ops_detect_edge_bulk_deploy` single-slug alerting for `verify_jwt=false`
   or security-sensitive slugs (see `docs/edge_deployment_control_model_2026-12-07.md`).
5. **Logging**: application-side invocation counters for public functions (7-day provider retention is insufficient
   for incident reconstruction).

## 8. UK GDPR Article 33 / 34 input for the controller

- Nature: confidentiality breach *possible* (diag: pseudonymous identifiers + operational status, unauthenticated
  read); integrity breach *possible* (wa-book-token: attributing bookings to a customer account, sending WhatsApp
  messages). No special-category data, no financial instrument data, no credentials.
- Likelihood of risk to individuals: **low** — identifiers are not directly identifying outside ONECAB; the only
  account-level effect would have left database traces, and none exist in the material window; nuisance messaging not
  observed.
- Awareness time (starts the 72-hour clock if the controller decides notification is required): the exposure was
  confirmed as live at **2026-12-07 10:28 UTC** (diag probe) and **2026-12-07 10:41 UTC** (wa-book-token probe).
  72 h ⇒ **2026-12-10 10:28 UTC**.
- Article 33: notify the ICO only if the controller concludes the breach is *likely* to result in a risk to
  individuals. On the evidence here the assessment points to **not likely**; the decision and its reasoning must be
  recorded in the breach register regardless (Art. 33(5)).
- Article 34: communication to data subjects is required only for *high* risk; evidence does not indicate high risk.
- Record the retention limitation explicitly: absence of evidence for the earlier period is a documentation gap, not
  evidence of absence.
