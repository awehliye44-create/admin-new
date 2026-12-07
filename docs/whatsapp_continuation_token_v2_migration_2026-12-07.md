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

Mixed-version exposure: 13:57:19 → 13:59:18 — the new webhook minted v2 links while older consumers (legacy-only
verification) were still live. A v2 link opened inside that window would have been refused with 401 until the
consumer's publication completed seconds later; the edge logs show no such request (operator probes only since
13:57:19). Legacy links minted before 13:57:19 remain valid on the new consumers until 19:59:18, so no legitimate
customer link was invalidated by the cutover.

### 7a. End-of-window verification (observed UTC)

| Event | Time |
|---|---|
| Deadline | **2026-12-07T19:59:18Z** |
| Probe start (script `/tmp/deploy/wa_window_end.sh`, output `/tmp/deploy/wa_window_end_1959.out`) | 20:14:51 (deadline+933 s; the earlier 17:59 probe used a mis-computed epoch and is discarded) |
| Probe end | 20:14:56 |
| `supabase secrets unset WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL` (project `thazislrdkjpvvghtvzo`) | **20:16:03 → 20:16:07** (`Finished supabase secrets unset.`, count=1) |
| Post-unset re-probe (`/tmp/deploy/wa_window_end_post_unset.out`) | 20:16:07 → 20:16:17 |

Results (identical before and after the unset — fail-closed with or without the secret once past the deadline):

| Probe | HTTP | Body |
|---|---|---|
| `guest-trip-status` / `guest-trip-realtime-session` / `guest-trip-action` with the **genuine stored legacy** token (session 024437d2; pre-deadline baseline 15:30:45Z was 404 "No live booking found" — signature accepted) | **401** | `Invalid or expired tracking link` |
| Same three consumers with forged legacy-shaped tokens | 401 | `Invalid or expired tracking link` |
| `create-guest-payment-intent` with genuine stored legacy / forged legacy book | 401 | `INVALID_CONTINUATION_TOKEN` |
| `whatsapp-booking-out-of-area-notify` with forged legacy book | 401 | `INVALID_CONTINUATION_TOKEN` |
| Forged / expired v2 | 401 | as above |
| Typed phone + out-of-area pickup (website-basis mint — v2 issuance path) | 400 | `OUTSIDE_AREA` (coverage gate before any session; path alive) |
| `whatsapp-webhook` POST unsigned | 403 | `invalid_signature` |

No duplicate cron / scheduled job was created for this check. The secret is gone; code-level absolute ceiling remains
`2026-12-09T00:00:00Z` and is unreachable with the secret absent. Permanent remediation is now complete for the
legacy window; the genuine positive-path identity-binding acceptance remains open pending D1 publish (§8.5).

## 8. Natural production evidence — trip MK-261207-001 (read-only audit, observed 2026-12-07 15:52–16:10 UTC)

Genuine customer booking, 1 h 53 min after activation (13:59:18). Nothing was modified; identifiers below are
truncated where they would reveal a customer. Sources: `function_edge_logs`, `function_logs` (Supabase analytics API),
production tables read with `supabase db query`, Management API `GET /functions`.

### 8.1 Artifact provenance

All six functions still run the published artifacts: `ezbr_sha256` and `updated_at` of all 327 functions are identical
to the `publisher_post` inventory snapshot of 13:59:25 (0 differences). Requests in this trip were served by
`whatsapp-webhook`, `create-guest-payment-intent`, `guest-trip-status`, `guest-trip-realtime-session` at the
artifacts activated 13:57:19–13:59:17. **No legacy signing material exists in these artifacts** for the financial path
(§4a / security floor), and every issuance row in this trip carries `kid = 7c6fe22e` (current key digest; format v2).
`whatsapp_continuation_tokens` since activation: 1 `inbound_whatsapp_message`, 5 `website_phone_entry`,
1 `derived_from_verified_token`; 0 legacy-format tokens exist (legacy is never recorded).

Observation (not a redeploy): the Management API now reports `version` **+1 for all 327 functions** relative to the
13:59:25 snapshot while `ezbr_sha256` / `updated_at` are unchanged — a platform counter/representation change. The
in-DB inventory detection must treat `version` alone as non-authoritative (see §8.5 D3).

### 8.2 Timeline (UTC)

| t | event | evidence |
|---|---|---|
| 15:52:58.165 | inbound text "Hi" from wa …24 (Meta → `whatsapp-webhook`, UA `facebookexternalua`) | `whatsapp_inbound_messages` processed 15:52:59.769, `workflow_action=menu_hint_sent`, attempt 1, no error; webhook latency `workflow_ms 1531 / total 1668` |
| 15:53:04.372 | interactive reply (Book) | processed 15:53:06.143, `book_link_sent`; webhook `workflow_ms 1716 / total 2032` |
| 15:53:04 | **authoritative issuance**: `jti a0cce217…`, purpose `book`, basis `inbound_whatsapp_message`, `kid 7c6fe22e`, issued_by `whatsapp-webhook`, expires 17:53:04 | `whatsapp_continuation_tokens` — **use_count 0, bound_customer_id null (never presented, see D1)** |
| 15:53:11–15:53:29 | booking page on iPhone: `get-mapbox-token`, `resolve-service-area` ×2, `calculate-route`, `whatsapp-booking-fares` (5 fares, PLATFORM_COLLECTED, 2.9 s) | `function_edge_logs` |
| 15:53:44.285 | `create-guest-payment-intent` → **400** (30 ms; input-validation class — body not logged) | |
| 15:53:49 | cgpi minted `website_phone_entry` token for typed wa …24 | issuance row `1b2a6e59…` |
| 15:53:51.433 | cgpi → **409 `PHONE_ALREADY_REGISTERED`** (`outcome: unverified_phone_existing_account`, 1 542 ms) — typed number belongs to an existing account; **no inbound-basis token presented ⇒ refused** | `function_logs` `GUEST_IDENTITY_REJECTED` |
| 15:54:02.189 | cgpi → **400** (25 ms; input-validation class) | |
| 15:54:19 | cgpi minted `website_phone_entry` token for typed wa …21 (different number) | issuance row `24ec9846…` |
| 15:54:21.589 / .640 | new guest customer **CU085** (phone …21, not previously registered; `phone_verified=true` is the guest-row convention, not the v2 ownership proof) | `customers` |
| 15:54:21.952 / .999 | `payment_sessions 12b031dc…` created, Revolut order `6b16d6ad…`, £5.00; `booking_snapshot.continuation_token = k2.7c6fe22e.…` (website token), `metadata.wa_id` set; cgpi 200 in 2 068 ms | |
| 15:54:37.668 | **Revolut ORDER_AUTHORISED** (16 s after checkout hand-off) | `revolut-webhook` v370 "verified event=ORDER_AUTHORISED … → status=authorized" |
| 15:54:38.148 | **trip created** `d1d53cd4…` MK-261207-001, `booking_source=whatsapp_booking`, instant, economy, MK; 2 ride offers broadcast (round 1) | `trips`, `ride_offers` |
| 15:54:41.7 / 42.0 | RIDE_OFFER push to 2 drivers (android + iOS, FCM v1, 1/1 sent each) | `send-driver-notification` |
| 15:54:44.57 | customer tracking page: `guest-trip-status` with the return-URL book token → exact stored-token binding → **track token minted** `c806f68b…` (basis `derived_from_verified_token`, kid 7c6fe22e, trip-bound, 6 h) | issuance row |
| 15:54:51.74 | **driver accepted** (`accept-offer` 615 ms, `fare_source original_fare`), other offer revoked, RIDE_STOP pushes | `ride_offers`, logs |
| 15:54:57.87 | `guest-trip-realtime-session` 200 (realtime token for the tracking page) | |
| 15:55:15.96 | driver arrived; pickup waiting geofence tick (`driver_presence`, 1.7 m) | |
| 15:55:32.27 | trip started (`finalize_pickup_waiting_and_start_trip_rpc`, 16 s counted, £0 waiting) | |
| 15:55:50.17 | **trip completed**; SSOT breakdown final 500, commission 15 % = 75, driver net 425; `TRIP_EARNING_PENDING` +425 (ledger `113b31c6…`); auto-capture queued; `trip-invoice-process generate_only` | `stop-workflow` 540 ms |
| 15:55:51.68 | **captured 500** (`finalize-trip-and-capture` same isolate, 1 957 ms), `provider_state COMPLETED` verified by `revolut_post_capture_retrieve`, provider fee 25p ACTUAL, `financial_operation_state CAPTURED`, `payment_resolution_status FINANCIAL_COMPLETION` | `payment_sessions` |
| 15:55:52.12 / .15 | `TRIP_EARNING_PENDING_RELEASE` −425, **`TRIP_EARNING_NET` +425** | `driver_wallet_ledger` |
| 15:55:53.11 | Revolut `ORDER_COMPLETED` webhook → status captured (idempotent confirm) | |
| 15:57:01 | WhatsApp conversation …24 back to `idle` | `whatsapp_conversations` |
| 16:00:05 | `ops_alerts` **`commission_missing:<trip>:<driver>`** critical, open (see D2 — false positive) | |

Customer notifications: web guest → no Customer push token (expected: `customer_trip_lifecycle_emitted … reason no_tokens`
for driver_arrived / trip_started / trip_completed; Live Activity skipped — no tokens). The customer channel was the
tracking page: 36 `guest-trip-status` polls in 68 s (≈1.9 s cadence, all 200, 260–2 155 ms) plus the realtime session.
Driver notifications: all FCM sends 1/1. Settlement: `driver_earning_settlement` empty (weekly Monday run — not yet due).
Customer invoice: `trip_invoice_events payment_gate blocked` 15:55:50.99 ("Awaiting provider capture confirmation",
0.7 s before capture landed), `block_next_check_at 16:10:50` — normal re-check path.

Performance: inbound → menu 1.6 s; Book tap → link 1.7 s; checkout hand-off → authorised 16 s; authorised → trip 0.5 s;
broadcast → accept 13.6 s; complete → captured 1.5 s; complete → driver net posted 2.0 s. Whole journey ("Hi" → captured)
2 min 54 s including two failed Pay & Confirm attempts (400, 409) and one refused number.

Errors / retries / duplicates / security alerts: 0 webhook errors (10 POSTs, all 200, all from Meta); 0 inbound retry;
0 duplicate sessions (one `client_action_id`), 0 duplicate trips/offers; 0 token-related security alerts
(`ops_detect_edge_bulk_deploy`, `edge_unlogged_deploy`: none). Pre-existing runtime warning observed every minute, not
WhatsApp-related: `scheduled-dispatch` v685 "DT1 tip reclaim failed: Module not found …/_shared/driverTipNotifyDurable.ts"
(deployed 2026-12-06 21:42 by the other session — reported to them, not changed here).

### 8.3 Security-architecture checks

| check | result |
|---|---|
| Genuine inbound Meta message, signature verified by `whatsapp-webhook` v2 artifact (unsigned/forged → 403 as probed 14:02) | **PASS** — 200 + processed rows, 0 errors |
| Authoritative issuance record for the inbound link (`inbound_whatsapp_message`, kid 7c6fe22e, v2) | **PASS** |
| New v2 signing key + token version in every token touched (webhook, cgpi, status refresh) | **PASS** — all `k2.7c6fe22e.` |
| No legacy signing fallback used | **PASS** — financial path has none; 0 legacy tokens recorded; artifacts unchanged |
| Website typed-number path cannot establish phone ownership of an **existing** account | **PASS (natural negative)** — 409 `unverified_phone_existing_account` for wa …24 |
| Booking continuation + session creation (website-basis v2 token stored, exact-token binding) | PASS |
| Revolut authorisation → trip → dispatch → accept → capture → commission → driver net | PASS (figures above; no financial record touched) |
| Tracking + realtime session via v2 tokens (book → track upgrade, trip-bound) | PASS |
| **Inbound-WhatsApp phone verification + customer identity binding** (`verifyPhoneOwnership` → `bound_customer_id`) | **NOT EXERCISED** — the inbound token never reached cgpi (D1); `use_count 0`, `bound_customer_id null` |

**Determination.** MK-261207-001 ran entirely on the new architecture and **no legacy fallback was used**. The security
controls behaved fail-closed in production (existing-account number without WhatsApp proof refused). It is **not**
full positive-path evidence for the identity-binding path, because the website never presented the WhatsApp-issued token.
Status: *production evidence — security controls PASS; identity-binding path UNVERIFIED pending D1.*

### 8.4 Confirmed defects

**D1 — Website never sends the WhatsApp-issued token (repo `onecab-premium-build`, pre-existing since `3cfc2e1`,
2026-09-26 "prefer mobile over stale ?wa= for checkout").**
`src/pages/WhatsAppBooking.tsx` requires a typed phone (`contactOk` ≥ 10 digits — Pay & Confirm is disabled without it),
and `src/lib/payments.ts` line 44 `const token = phone ? undefined : req.continuationToken || undefined;` drops
`continuation_token` whenever a phone is present. Consequence: every WhatsApp-originated booking is downgraded to
`website_phone_entry`; existing-account customers who book from their own WhatsApp link now get **409
`PHONE_ALREADY_REGISTERED`** (correct backend behaviour since PR #153 — before PR #153 the same path booked under the
existing account *without* proof, which was the vulnerability). In this trip the customer worked around it by typing a
second number, creating a new guest identity (CU085) not bound to the WhatsApp number. Correction (website only, no
backend change): always send `continuation_token` when present and let the backend decide (`cgpi` already falls back to
the typed number when the token is stale/invalid, and refuses a typed number only when it belongs to an existing account
without proof). Optional: when a valid inbound token is present, prefill/lock the phone field to the token's number.
Not applied here — different repository and outside this read-only audit; **owner decision required** (it is the
blocking item for the genuine positive-path acceptance test).

**D2 — `ops_detect_missing_commissions` false positive for every completed card trip (pre-existing detector drift).**
It accepts commission evidence only from `payments` rows or `PLATFORM_COMMISSION`/`COMPANY_COMMISSION` ledger rows.
For card trips the current architecture records commission in `trips.commission_pence` + `TRIP_EARNING_NET`
(no `payments` row): 0 of 77 completed card trips in the last 10 weeks have the expected rows. The detector only began
firing on 2026-12-06 21:58 (3 alerts: MK-261206-001, MK-261206-002, MK-261207-001) after migration 183000 repaired
`ops_run_all_detections`; previous alerts auto-resolved by the 6 h stale sweep, not by data. Commission for
MK-261207-001 **is** recorded (75p = 15 %). Proposed correction (monitoring only, no financial change): count
`trips.commission_pence > 0 AND payment_status = 'captured'` with a matching `TRIP_EARNING_NET` ledger row as evidence
for card trips. Not applied — awaiting owner approval; the open alert `1423fef1…` should be acknowledged as false.

**D3 — Management API `version` counter shifted +1 for all 327 functions with unchanged artifacts** (observation).
Rule (b) of `ops_detect_edge_bulk_deploy` must not treat a version-only change as a deployment; the first scheduled
snapshot (after the Vault token is configured) must be checked for this before any `edge_unlogged_deploy` alert is
trusted. Verify by comparing `ezbr_sha256` + `provider_updated_at`, which are unchanged.

### 8.5 Corrections applied (directive 17:00 UTC — D1/D2/D3 approved; observed UTC)

**D1 — website (`onecab-premium-build` commit `ec9d1f3`, pushed 17:16:03; publish preflight PASS
`CANONICAL_PUBLISH_PASS` HEAD=`ec9d1f36…`).** `src/lib/payments.ts` now forwards `continuation_token` whenever the
page's identity decision kept it (was dropped whenever a phone was present). New `src/lib/whatsappContinuation.ts`:
unverified claim decode (display/matching only); `resolveCheckoutIdentity` keeps the token when the typed number is
empty or equals the token's number, and releases it (token **not** sent, typed number only, backend decides →
`PHONE_ALREADY_REGISTERED` if that number belongs to an account) when a different number is typed; URL-first token
resolution with per-tab `sessionStorage` memory (refresh / in-site navigation / fresh link supersedes); release memory
bound to the token; stable `client_request_id` per booking intent (duplicate taps / retries reuse the same backend
idempotency key). Page: phone pre-filled and read-only from the token with "Use a different number" / "Use my WhatsApp
number", contact gate satisfied by the WhatsApp identity, expired-link notice, registered-number toast with safe
recovery copy; 6 new `booking.*` keys in en-GB + 18 locales. No client-side `phoneVerified`, no account creation, no
`PHONE_ALREADY_REGISTERED` bypass. Tests: `src/test/whatsappContinuationIdentity.test.ts` (33 cases — genuine link,
matching number in 4 formats, different number, new guest, website-only, missing/expired/forged/legacy/track/revoked
tokens, refresh/navigation, fresh-link supersede, duplicate checkout, cross-customer A↔B, source lock); full suite
174/175 (the 1 failure is the pre-existing `driverPortalReuse` cross-repo path test, unrelated). Bundle marker
`wa-token-flow/2026-12-07-d1` compiled into the `WhatsAppBooking-*.js` chunk (`vite build` verified).
**Deployment: owner Lovable Publish required** — live chunk at 17:18 was still `WhatsAppBooking-C66Rp2Or.js` without the
marker (pre-D1 artifact). Post-publish check: `/tmp/deploy/verify_d1_live.sh` → `D1_LIVE_MARKER_PRESENT`. The genuine
positive-path acceptance (inbound WhatsApp issuance bound to the correct existing customer) remains **OPEN** until the
owner publishes and books from a registered number.

**D2 — detector (`admin-new` commit `ac02a6a5`; migrations `20270310192000` applied 17:25:27 and `20270310193000`
applied 17:26:22, both guarded after a dry run with `ROLLBACK`).** Read-only trace of every completed trip
(all time): the only collection models ever used are `PLATFORM_COLLECTED` (card/Apple Pay/Google Pay, 192 trips) and
`DRIVER_COLLECTED_COMMISSION_WALLET` (cash, 17 trips, last 2026-08-06); no corporate/deferred trip exists. Canonical
card evidence = `trips.commission_pence` + exactly one `TRIP_EARNING_NET` ledger row; 181/181 captured platform trips
have both and 179/181 satisfy `commission + net = fare` (the two exceptions are null-fare fixture leftovers excluded by
the `gross > 0` filter). `payments.commission_amount_pence` rows: 0; `PLATFORM_COMMISSION` ledger rows: 22 trips. New
`ops_classify_trip_commission(trip)` → `ok | missing | duplicate | incorrect | awaiting_capture | not_applicable` per
model; detector emits `commission_missing` / `commission_duplicate` / `commission_incorrect` only (uncaptured
completed trips are `awaiting_capture`, owned by the payment detectors). Replay on the live function: **77/77** card
trips of the last 10 weeks `ok`; 179/179 captured platform trips `ok`; 13 historical cash trips with no commission
evidence anywhere still classify `missing` (genuine positives preserved). Resolution migration is evidence-gated
(trip must classify `ok`): alert `1423fef1…` (MK-261207-001) resolved 17:26:23 with `resolution=false_positive` +
classification evidence in metadata; `2c29a255…` / `143027fc…` (MK-261206-001/002, already auto-resolved) annotated;
3 events closed; nothing deleted, 330-row alert history intact. Detection runs at 17:25/17:30 produced no commission
events. Lock: `supabase/tests/_shared/opsCommissionDetectorPaymentModelLock.test.ts` (13 cases incl. negative:
missing / duplicate / incorrect / cash without debt). No change to capture, rates, earnings, ledger, settlement or
payment records.

**D3 — inventory detection (`admin-new` commit `a9785c0e`; migration `20270310194000` applied 17:33:50, guarded after
dry run).** Comparison of the live Management API inventory (327 functions) with snapshot `7676e59c` (publisher_post
13:59:25): version +1 for 327/327, **0** differences in `ezbr_sha256`, `verify_jwt`, `entrypoint_path`,
`updated_at`. New `ops_edge_classify_change()` orders evidence as artifact (checksum; fail-closed when a checksum is
unavailable) → config (`verify_jwt` / entrypoint) → redeploy (`updated_at` moved, same artifact) → `counter_only` →
none; `ops_edge_publisher_record_matches()` matches a `deployed` log row by `post_ezbr_sha256` (version only when no
checksum). Unlogged-deploy alerts fire only for artifact/config changes without a publisher record; same-artifact
redeploy without a record is a warning; `counter_only` is one non-alerting `edge_version_counter_drift` event per
snapshot. Rolled-back dry run against the live +1 inventory: 0 alerts, 1 info event (327 functions); synthetic
artifact change on `create-guest-payment-intent` → critical financial alert, `verify_jwt` flip → critical, config change
→ warning, same-artifact redeploy of an unpublished slug → warning. Bulk-cluster, retired-restored, unmanaged,
`verify_jwt`, checksum-drift and collection/staleness rules unchanged. Live confirmation against the next scheduled
snapshot (18:17 request / 18:20 ingest): see §8.6.

### 8.6 D3 live confirmation (observed UTC)

- 18:17:00 — scheduled snapshot did **not** run: `edge_inventory_collection_failed:config`
  (`EDGE_INVENTORY_READONLY_TOKEN_NOT_CONFIGURED`; the scoped read-only token is still to be stored in Vault by the
  owner — pre-existing blocker, no credential was added by this session).
- 18:22:39 — one manual read-only snapshot taken with the existing `scripts/edge-inventory-snapshot.sh`
  (snapshot `94f4b932…`, source `manual`, 327 functions) so the corrected detector could be exercised on the real
  provider state.
- 18:22:44 — `ops_detect_edge_bulk_deploy()` on `94f4b932` vs `7676e59c`: `edge_version_counter_drift_functions = 327`,
  `edge_unlogged_deploy = 0`, `edge_unlogged_financial_deploy = 0`, `edge_unlogged_redeploy_same_artifact = 0`,
  `edge_verify_jwt_changed = 0`, `edge_artifact_checksum_drift = 0`, `edge_retired_slug_restored = 0`,
  `edge_unmanaged_slug_present = 0`. One non-alerting `info` event `edge_version_counter_drift` (327 functions,
  `alert_id = null`). Open Edge alerts unchanged: `edge_bulk_deploy:2026-12-07T06:55` (the genuine incident-day bulk
  deployment, owner review) and `edge_inventory_collection_failed:config` (Vault token).
