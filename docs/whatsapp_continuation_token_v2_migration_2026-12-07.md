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

## 4a. Hardening added after review (2026-12-07, same PR)

- **Previous-key acceptance is bounded**: `WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS` is only honoured together with
  `WHATSAPP_CONTINUATION_SIGNING_KEY_PREVIOUS_UNTIL` (ISO-8601, in the future, ≤ 7 days ahead). A missing, past,
  malformed or >7-day value disables the previous key — it cannot silently persist.
- **Legacy window has a code ceiling**: `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL` is clamped to
  `WHATSAPP_CONTINUATION_LEGACY_ABSOLUTE_CEILING = 2026-12-09T00:00:00Z`. After the ceiling no secret value can
  re-enable legacy acceptance without a code change (which the publisher security floor and lock test govern).
- **Revocation enforced by every consumer**: `guest-trip-status`, `guest-trip-action`, `guest-trip-realtime-session`
  now call `assertWhatsAppContinuationIssuanceLive` after signature verification — a v2 token with no issuance row,
  or whose row is revoked / mismatched (kid, purpose, wa_id, trip), is refused 401. `create-guest-payment-intent`
  and `whatsapp-booking-out-of-area-notify` already required a live issuance row.
- **Supersession ordering**: the webhook records the new book-link issuance, sends it, and supersedes the older
  links only after Graph accepts the send — a failed send never strands the customer without a valid link.
- **Rotation migrates links**: `guest-trip-status` only reuses a presented track token when it is v2 **and** signed by
  the current key; tokens verified under the previous key are re-minted under the current key.
- **Issuance table** (`whatsapp_continuation_tokens`): RLS enabled, **0 policies** (no anon/authenticated access);
  `service_role` grants reduced to `INSERT, SELECT, UPDATE` (DELETE/TRUNCATE/REFERENCES/TRIGGER revoked); guard
  trigger makes `bound_customer_id` write-once, revocation permanent, identity columns immutable, and DELETE allowed
  only inside `whatsapp_continuation_tokens_purge()` (GUC `onecab.whatsapp_continuation_purge`, `set_config` local,
  minimum keep 7 days); daily pg_cron purge `10 3 * * *`; indexes on `wa_id`, `trip_id`, `expires_at`.
- **Publisher security floor (Gate 2b)**: `scripts/edge-function-inventory.json` `security_floor` requires the
  fail-closed signing implementation and forbids the retired oracle / degraded fallback strings in the published tree.
  `--rollback-to` any SHA that fails the floor is refused — rollback cannot restore the insecure code. Verified:
  `origin/main` tree → refused (rc 1); branch tree → allowed.
- **Harness-only hook**: `WHATSAPP_GRAPH_BASE_URL` (unset in production → `https://graph.facebook.com`).

## 4b. Isolated end-to-end regression (local stack, 2026-12-07)

Environment: Supabase CLI 2.109.0 local stack loaded with the **production schema only** (no production data),
migration 189000 applied, six functions served from the branch tree with `--no-verify-jwt`, a mock Graph API on
`host.docker.internal:8099` capturing outbound messages, synthetic service area / region / customers / sessions /
trips (`/tmp/deploy/wa_e2e/fixtures.sql`), test keys that are not production. No paid booking, no Revolut call, no
customer charge, no production write.

| Phase | Checks | Result |
|---|---|---|
| baseline (key A) | webhook GET challenge (correct / wrong token); POST without signature → 403; wrong signature → 403; valid Meta signature → 200; "book"/"track" messages mint v2 links recorded as `inbound_whatsapp_message`; `guest-trip-status` with valid track token 200 / forged 401 / expired 401 / revoked 401 / unissued 401 / other-trip 401 / legacy outside window 401; `guest-trip-action` cancel with book token exact-stored-token binding; realtime-session token minted; out-of-area notify: inbound token sent, website-basis token 403, forged 401; `create-guest-payment-intent` token gate: legacy 401, forged 401, expired 401, unissued 401, track-purpose 401, valid inbound & website tokens pass the token gate (reach the later fare gate — external routing/pricing not available locally); 12 concurrent binding attempts → exactly 1 winner | **35/35** |
| identity gate (`ensureWhatsAppGuestCustomer` direct) | existing account + typed number refused; website-basis token refused for existing account; inbound token allowed and bound to customer A; same-customer retry allowed; token A presented for customer B refused; token A with phone B refused; revoked / superseded / derived refused; new guest created for unknown number; retyped number on existing account refused | **13/13** |
| legacy-window (`LEGACY_VERIFY_UNTIL` = now + 6 h) | legacy track token accepted only via exact stored binding; legacy book never accepted on financial path or out-of-area; phone-id-only material never accepted; window end → refused | **7/7** |
| rotated (key B current, key A previous, `PREVIOUS_UNTIL` + 6 h) | previous-key token verifies; re-minted under current kid; current-key token verifies | **3/3** |
| rolled-back (key A current, key B previous) | mirror of rotated | **3/3** |
| no-key | all five token consumers/producers → 503; webhook still answers 200 to Meta but sends **no** book/track link (`book link not sent` / `track link not sent`), no issuance row created | **pass** |

Pre-existing Deno type errors (10, identical on `main`): `guest-trip-action/lib/whatsappPassengerInvoke.ts`
never-typed select, `guest-trip-action/index.ts` SupabaseClient generic ×4, `_shared/guardedProviderCaptureSSOT.ts`
`ProviderEnvironment` re-export. All are type-level and outside the token / issuance / signature paths; the paths
above were exercised at runtime by the harness. Tracked separately — not fixed in this PR, type safety not weakened.

## 5. Rollout order (mixed-version safe)

Compatibility during deployment: consumers accept legacy tokens inside the bounded window and v2 tokens; producers
mint only v2. Any ordering of the six publications is therefore safe, but all six are published in **one** publisher
run so the window of mixed bundles is seconds.

1. Apply migration `20270310189000` with the guarded procedure (dry run with `ROLLBACK`, then apply).
2. Set Edge secrets from a 600-permission temporary file (never printed): `WHATSAPP_CONTINUATION_SIGNING_KEY`
   (`openssl rand -base64 48`, 384 bits), `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL = <activation + 6 h>`.
   Confirm `WHATSAPP_APP_SECRET` is already set (webhook signature verification is live on `main`).
3. Merge PR #153 fast-forward only after CI passes on the exact merge candidate; wait for `main` CI.
4. Publish `whatsapp-webhook guest-trip-status guest-trip-action guest-trip-realtime-session
   create-guest-payment-intent whatsapp-booking-out-of-area-notify` in one controlled-publisher run with
   `--approve-financial`. Record activation time = publisher completion.
5. Verify live artifact checksums (`ops_edge_publish_log`, `docs/edge_publish_log/publish-log.jsonl`), detection
   `ops_detect_edge_bulk_deploy()` → 0 alerts (authorised publication), webhook GET challenge unchanged.
6. At activation + 6 h: verify legacy acceptance ended, expired legacy cannot create bookings / phone verification,
   current tokens operate, no fallback remains; unset `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL`.

Rollback: `--rollback-to` a SHA that satisfies the security floor only (any SHA at or after this PR). The
pre-PR `main` is refused by Gate 2b. The table is additive and harmless.

## 6. Verification matrix

| Case | Method | Status |
|---|---|---|
| Fail closed without key / short key / no phone-id-only fallback | `whatsappContinuationTokenV2Lock` test 1 | pass (unit) |
| Mint/verify, kid, jti, iat/exp, max TTL, tamper, forged key, kid spoof | test 2 | pass |
| Key rotation (previous verifies only with bounded UNTIL), rollback, legacy ceiling clamp | test 3 | pass |
| Legacy rejected by default / only in window / phone-id-only never built / legacy never satisfies issuance | test 4 | pass |
| Phone verification needs inbound basis + same customer; revoked / superseded / expired / other-customer refused | test 5 | pass |
| Source lock: all producers/consumers on v2, financial path no legacy/expired, out-of-area needs issuance, session consumers keep exact-token binding | test 6 | pass |
| Existing tests (`whatsappWebhookLock` 80, `guestTripCancelFixturesLock`, `h3AllowExpiredBookTokenBound`) | updated to v2 API | pass |
| Migration DDL, guard trigger (rebind / delete refused), touch, purge | local Postgres BEGIN/ROLLBACK | pass |
| Deno type check | same 10 pre-existing errors as `main` (guest-trip-action lib, revolutOrders), none new | pass |
| Existing customer booking via WhatsApp link → books under own account | isolated e2e identity gate (§4b) | pass (local); production smoke after deploy with test number, no charge |
| New guest booking (typed number) → new guest account only | §4b identity gate | pass (local) |
| Webhook GET challenge unchanged; signature required for POST | §4b baseline | pass (local); re-check after deploy |
| Booking continuation → Revolut return → track page | token gate + session binding §4b; Revolut leg not reproducible locally | pass (token/session); production smoke without charge |
| Trip tracking / cancellation / realtime session with v2 token | §4b baseline | pass (local) |
| Out-of-area notification with v2 token; forged/legacy rejected | §4b baseline | pass (local) |
| Cross-customer denial (token A on booking B) | §4b identity gate + exact-token binding | pass (local) |
| Missing signing configuration → 503 / no link | §4b no-key | pass (local) |
| Revocation enforced in all 5 consumers; previous-key UNTIL bound; legacy ceiling; publisher floor | V2Lock tests 5–7 + e2e | pass |

## 7. Production activation record (observed UTC, 2026-12-07)

| Event | Time |
|---|---|
| Migration `20270310189000` applied (guarded, after dry run with ROLLBACK) | 13:36:27 |
| Secrets set: `WHATSAPP_CONTINUATION_SIGNING_KEY` (384-bit, never printed), `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL` | 13:37 (provisional until 20:01:44) → corrected 14:01 to exact value |
| PR #153 merged ff `db50c712`; `main` CI success | 13:36:04 / 13:42 |
| Publisher dry run (all gates incl. 2b) `5f6e2df4`; CI success | 13:50 / 13:56 |
| Publisher deploy: webhook v138 13:57:19, status v107 13:57:31, action v94 13:57:50, realtime v20 13:58:12, cgpi v128 13:59:05, out-of-area v36 13:59:21 (log rows) | **activation 13:59:18** (last artifact live) |
| **Legacy acceptance deadline** | **2026-12-07T19:59:18Z** |
| Checksums verified against live inventory; `ops_detect_edge_bulk_deploy()` 0 alerts; negative probes pass (incident record §5c) | 14:00–14:04 |

Mixed-version exposure: 13:57:19 → 13:59:18 (new webhook minting v2 while older consumers still live) — safe by
design: old consumers verify the v2 signature with the current key? **No** — old consumers only know legacy material,
so a v2 link opened in that 2-minute window would have been refused with 401 until the consumer was published; no
such request occurred (edge logs: only operator probes since 13:57:19). Legacy links minted before 13:57:19 remain
valid on the new consumers until 19:59:18.

End-of-window checks (due ≥ 19:59:18 UTC): legacy token refused by all session consumers; expired legacy cannot
create bookings or phone verification; current v2 tokens operate; no fallback material in code (`security_floor`);
then unset `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL`.
