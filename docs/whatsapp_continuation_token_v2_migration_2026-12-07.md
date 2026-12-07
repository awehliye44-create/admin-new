# WhatsApp continuation token v2 — architecture, migration window and verification (2026-12-07)

Branch `feat/whatsapp-continuation-token-v2` (review only — **not deployed, no production secret changed,
migration 20270310189000 not applied**). Directive 2026-12-07 11:44 §2/§3; incident SEC-2026-12-07-01.

## 1. Token producers and consumers (audit at HEAD)

| Role | Function | Before | After (branch) |
|---|---|---|---|
| producer | `whatsapp-webhook` → `_shared/whatsappWorkflow.ts` `sendBookContinuation` / `sendTrackContinuation` | signed with `verifyToken:phoneNumberId`, degraded to `:phoneNumberId` if verify token missing | v2 with dedicated key; fail closed (`book_link_unavailable` / `track_link_unavailable`); issuance recorded with basis **inbound_whatsapp_message** (request authenticated by Meta `X-Hub-Signature-256`); new book link supersedes earlier webhook book links for the same `wa_id` |
| producer | `create-guest-payment-intent` (website-typed phone) | same material | v2; issuance basis **website_phone_entry**; 503 if the record cannot be written |
| producer | `guest-trip-status` (track refresh) | same material | v2; basis **derived_from_verified_token**; legacy-format tokens always upgraded to v2 |
| consumer | `guest-trip-status`, `guest-trip-action`, `guest-trip-realtime-session` | verify (legacy); `allowExpired` for `book` | v2 (+ legacy only inside the bounded window via `acceptLegacy`); ownership binding unchanged: book-without-trip resolved by **exact stored `booking_snapshot.continuation_token`**, trip-bound tokens checked against the trip owner's `wa_id` |
| consumer | `create-guest-payment-intent` (`?wa=` continuation) | signature ⇒ `phoneVerified=true` ⇒ book under existing account | v2 only, strict expiry, **no legacy**; phone ownership = issuance row with basis inbound_whatsapp_message, unrevoked, unsuperseded, unexpired, `wa_id`/`kid`/`jti` match, **and** bound to this customer (`bound_customer_id` write-once, first use pins) |
| consumer | `whatsapp-booking-out-of-area-notify` | signature only | v2 only, strict expiry, issuance row required (any basis) |
| unrelated | `whatsapp-webhook` GET challenge | `WHATSAPP_WEBHOOK_VERIFY_TOKEN` | unchanged — that secret is no longer used for any signing |
| unrelated | outbound Graph sends | `WHATSAPP_PHONE_NUMBER_ID` + access token | unchanged |

Secrets after cutover: `WHATSAPP_CONTINUATION_SIGNING_KEY` (new, ≥32 random chars; recommend 48 base64url chars from
`openssl rand -base64 36`), optional `WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS` (rotation), optional
`WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL` (ISO-8601; absent ⇒ legacy never accepted). `WHATSAPP_WEBHOOK_VERIFY_TOKEN`
and `WHATSAPP_PHONE_NUMBER_ID` are **not rotated** (not required — they no longer protect anything token-related after
the window; rotation would only disturb the Meta webhook/Graph configuration).

## 2. Token properties

- Format `k2.<kid>.<b64url("2:purpose:waId:tripId:iat:exp:jti")>.<hmac-sha256-hex>`; kid = sha256(key)[0:8].
- Explicit `iat`/`exp`; TTL clamped to 60 s … **6 h** (`WHATSAPP_CONTINUATION_MAX_TTL_SECONDS`); tokens whose span
  exceeds the maximum are rejected even if correctly signed; `iat` more than 5 min in the future rejected.
- Purpose binding (`book`/`track`), identity binding (`waId` digits), trip binding (`tripId`), key binding (`kid`).
- Replay: links are deliberately re-openable by the customer (bearer capability) — protection is strict expiry,
  revocation, supersession, trip/owner binding, and for the financial step `bound_customer_id` (a token replayed
  for a different customer is refused). `use_count` / `last_used_at` give observability.
- Selective invalidation: `revokeWhatsAppContinuationTokens` by `jti`, `wa_id` or `trip_id` (never blanket);
  supersession on new webhook book link; expiry.

## 3. Link formats investigated (static and dynamic)

| Format | Where | Token? | Impact |
|---|---|---|---|
| `https://wa.me/<number>?text=…` click-to-chat (website buttons, printed QR codes) | onecab-premium-build `src/lib/whatsapp.ts` | no — opens WhatsApp; the webhook then issues a fresh v2 link | none |
| `https://onecab.net/whatsapp-booking` (no query) | website nav | no — guest types a number | none |
| `…/whatsapp-booking?wa=<token>` | WhatsApp book message (TTL 2 h) | book | legacy tokens in flight at cutover: ≤ 2 h |
| `…/whatsapp-track?wa=<token>` | WhatsApp track message (1 h), status refresh (6 h), Revolut return URL (book token) | track / book | legacy track ≤ 6 h; legacy **book** tokens stored in `payment_sessions.booking_snapshot.continuation_token` keep opening *their own* session via `allowExpired` for the session's life |
| `?t=` / `?token=` | older web links, same token body | same | same |

Production state 2026-12-07 12:05 UTC: 38 sessions carry a stored legacy token; **0 live trips** and **4 abandoned
`pending_payment` sessions (14–21 Nov, no trip)** reference them; 2 September sessions belong to `expired` trips.
There is no legitimate stored legacy token that a customer could still need.

## 4. Minimum safe migration window

- Legacy acceptance is **only** honoured by the three session consumers, which already bind every lookup to the exact
  stored token or the trip owner's `wa_id`. The retired oracle minted `book:<waId>::<exp>` tokens that are never stored
  → they resolve to nothing in these consumers, before and after. Legacy acceptance therefore cannot reintroduce the
  oracle vulnerability or unverified existing-account booking (those two paths accept **v2 + issuance only**).
- Longest legitimate legacy lifetime = 6 h (track refresh). Set `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL` =
  cutover + **6 h**, then remove the variable. Re-run the stored-token query at cutover; if any live trip still holds a
  legacy book token, extend only until that trip ends (expected: none).
- Recovery for expired / revoked / legacy links (existing behaviour, unchanged): `/whatsapp-booking` maps
  `CONTINUATION_TOKEN_REQUIRED` / `INVALID_CONTINUATION_TOKEN` to the `booking.toastLinkIssue*` toast; a typed number that
  belongs to an existing account returns 409 `PHONE_ALREADY_REGISTERED` ("Book in the ONECAB app or use the booking link
  sent to you on WhatsApp") — no other customer's data is revealed. Any WhatsApp message to the business number makes the
  webhook issue a fresh v2 link bound to the sender's `wa_id` only. Track links: `guest-trip-status` returns 401 for an
  unknown/expired token and the page asks the customer to request a new link on WhatsApp.

## 5. Rollout order (for approval — nothing executed)

1. Apply migration `20270310189000` (guarded per-file apply; creates table, guard trigger, touch/purge functions).
2. Set `WHATSAPP_CONTINUATION_SIGNING_KEY` (generated offline, never printed) and
   `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL = <cutover + 6 h>` as Edge secrets.
3. Publish via the controlled publisher (slugs with changed bundles: `whatsapp-webhook`, `guest-trip-status`,
   `guest-trip-action`, `guest-trip-realtime-session`, `create-guest-payment-intent`,
   `whatsapp-booking-out-of-area-notify`; `create-guest-payment-intent` matches the financial pattern →
   `--approve-financial`).
4. Verification matrix (§6) on staging-equivalent flows with a test WhatsApp number.
5. After the window: unset `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL` (no redeploy needed — read at request time).
6. Add `whatsapp_continuation_tokens_purge()` to the 03:00 UTC operations cleanup (separate change).

Rollback: republish previous `main` SHA for the same slugs (legacy material still exists in secrets); the table is
additive and harmless.

## 6. Verification matrix

| Case | Method | Status |
|---|---|---|
| Fail closed without key / short key / no phone-id-only fallback | `whatsappContinuationTokenV2Lock` test 1 | pass (unit) |
| Mint/verify, kid, jti, iat/exp, max TTL, tamper, forged key, kid spoof | test 2 | pass |
| Key rotation (previous verifies), rollback | test 3 | pass |
| Legacy rejected by default / only in window / phone-id-only never built / legacy never satisfies issuance | test 4 | pass |
| Phone verification needs inbound basis + same customer; revoked / superseded / expired / other-customer refused | test 5 | pass |
| Source lock: all producers/consumers on v2, financial path no legacy/expired, out-of-area needs issuance, session consumers keep exact-token binding | test 6 | pass |
| Existing tests (`whatsappWebhookLock` 80, `guestTripCancelFixturesLock`, `h3AllowExpiredBookTokenBound`) | updated to v2 API | pass |
| Migration DDL, guard trigger (rebind / delete refused), touch, purge | local Postgres BEGIN/ROLLBACK | pass |
| Deno type check | same 10 pre-existing errors as `main` (guest-trip-action lib, revolutOrders), none new | pass |
| Existing customer booking via WhatsApp link → books under own account | end-to-end with test number after deploy | **pending deploy** |
| New guest booking (typed number) → new guest account only | end-to-end | pending |
| Webhook GET challenge unchanged | curl hub.challenge after deploy | pending |
| Booking continuation → Revolut return → track page | end-to-end | pending |
| Trip tracking / cancellation / realtime session with v2 token | end-to-end | pending |
| Out-of-area notification with v2 token; forged/legacy rejected | end-to-end | pending |
| Cross-customer denial (token A on booking B) | end-to-end | pending (unit-covered by exact-token binding tests in `guestTripCancelFixturesLock`) |
| Missing signing configuration → 503 on all six functions | end-to-end on staging | pending |
