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

## 5a. Containment verification — checks performed 2026-12-07 12:21–12:35 UTC (BEFORE the calculated 12:53:51 UTC deadline)

Directive 11:44 §4: containment is **not** asserted from endpoint removal or elapsed lifetime alone.

Chronology correction (directive 12:54 §6): the earlier report labelled "as of 12:45 UTC" presented this section as
verification *after* 12:53 UTC. The checks below were in fact **observed 12:21–12:35 UTC**; 12:53:51 UTC is a
**calculated** expiry deadline (last possible mint 10:53:51 + 7 200 s), not an observation. Observations made after
the deadline are in §5b. Evidence (observed 12:21–12:35 UTC):

| Check | Result |
|---|---|
| Retired artifact TTL | `wa-book-token` v84 source (`docs/edge_retirements/2026-12-07_wa-book-token/source`, sha256 `e9bc4b86…`) hard-codes `exp = now + 7200`; no caller-controlled TTL, no `track` purpose. Last possible mint ≤ 10:53:51 UTC (publish-log `retired` row) ⇒ every oracle token expired ≤ **12:53:51 UTC**. |
| Endpoint | Management API inventory 12:21 UTC: `wa-book-token` absent (327 live, 0 unmanaged); publisher gate 2 refuses the retired slug. |
| Invocations of the retired slug, 10:28 → 12:35 UTC (provider logs, `function_id a8b2c782…`) | **3** (corrected 13:34 UTC from "2" by re-query on `request.pathname`): 10:41:17 GET 200, 10:53:38 GET 200, 10:53:48 GET **404** — all `curl/8.7.1`, London, = the operator probes (dry run, retire `probe_pre`, retire `probe_post`). No third-party invocation after awareness. |
| Consumers that could still accept a signed legacy token | Enumerated by source on `main` `99a94503`: `create-guest-payment-intent`, `whatsapp-booking-out-of-area-notify` (strict expiry — `exp <= now` ⇒ reject; verified in `whatsappContinuationToken.ts:111`), `guest-trip-status`, `guest-trip-action`, `guest-trip-realtime-session` (strict first, then `allowExpired` **only for `purpose=book` and only when the token string equals the stored `payment_sessions.booking_snapshot.continuation_token` for that `wa_id`**). No other Edge function, web page or native app verifies these tokens (web only forwards `continuation_token`). Live artifacts of all five consumers are v105/v92/v18/v126/v34 from the 06:55 UTC bulk deploy — same code as `main`. |
| Could an oracle token still open a session via `allowExpired`? | Only if an attacker had used it to create a session **before** 10:53 (that token would then be their own session's stored token — self-access only). Production: payment sessions created since awareness 10:28 UTC = **0**; sessions with a stored token on a pre-existing customer account since 10:28 = **0**; guest/web/WhatsApp trips created since 10:28 = **0**. Since 2026-11-21 (phoneVerified path live): 1 session, new guest, no trip. |
| Invocations of all consumers since awareness | `create-guest-payment-intent`, `whatsapp-booking-out-of-area-notify`, `guest-trip-*`, `whatsapp-webhook`: **0** requests 10:28 → 12:35 UTC (only the cron sweeps `whatsapp-session-expire` 116 × 200, `whatsapp-inbound-retry-sweep` 58 × 200). |
| Signing material | Unchanged; legacy tokens minted by the genuine webhook remain verifiable until the v2 cutover (PR #153). This does not extend the oracle exposure: no new oracle tokens can be minted, all existing ones are expired for strict consumers, and session consumers bind to stored tokens. |

Conclusion: the oracle path is contained — no token minted by the retired endpoint can be accepted by any
consumer after 12:53:51 UTC except as a key to the holder's own pre-existing session, and no such session exists.
Residual R2–R4 (shared signing material, no revocation, signature-as-verification) are addressed by PR #153 (see §5c).
R1 (7-day log retention) is unchanged: the period 2026-09-15 → 2026-11-30 cannot be reconstructed.

## 5b. Observations AFTER the calculated deadline (observed 2026-12-07 13:30–13:34 UTC)

| Observation (actual timestamp) | Result |
|---|---|
| 13:30:19 UTC — production DB (`now()` returned by the query) | payment sessions created since 10:28 UTC = **0**; trips since 10:28 = **0**; sessions with `booking_source=whatsapp_booking` since 10:28 = **0**; sessions carrying a `continuation_token` since 10:28 = **0**. |
| 13:33:55 UTC — provider edge logs, window 12:53:51 → 13:33:55 UTC, `request.pathname` matching `create-guest-payment-intent`, `whatsapp-booking-out-of-area-notify`, `guest-trip-status`, `guest-trip-action`, `guest-trip-realtime-session`, `whatsapp-webhook`, `wa-book-token`, `/diag` | **0 requests** (empty result). Control query on 10:00 → 12:53:51 returned the known operator probes only (`/diag` 6 × 10:28:38–10:29:43; `wa-book-token` 3 × 10:41:17–10:53:48), confirming the query shape. |
| Calculated vs observed | Deadline 12:53:51 UTC is derived from the retired artifact's fixed 7 200 s TTL and the last possible mint (publish-log `retired` row 10:53:51). The observations above are the first evidence recorded after that instant; they show no consumer traffic and no session/trip creation across the entire window 10:28 → 13:33 UTC. |

## 5c. Permanent remediation deployed (PR #153 — observed timestamps)

| Step | Observed (UTC) |
|---|---|
| Migration `20270310189000` (issuance table, RLS, guard trigger, purge cron) applied via guarded procedure | 13:36:27 (post-apply: table present, RLS on, 0 policies, `service_role` INSERT/SELECT/UPDATE only, grantees `postgres,service_role`, 4 indexes, cron job 1, migration recorded) |
| Dedicated signing key (`openssl rand -base64 48`, 384 bits) + `WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL` set as Edge secrets (names only; value never printed) | 13:37 |
| PR #153 merged fast-forward (`db50c712`, CI success on the exact SHA); `main` CI success | 13:36:04 / 13:42 |
| Controlled publisher (`src=5f6e2df4`, CI success, Gate 2b security floor, financial approval recorded): `whatsapp-webhook` v138, `guest-trip-status` v107, `guest-trip-action` v94, `guest-trip-realtime-session` v20, `create-guest-payment-intent` v128, `whatsapp-booking-out-of-area-notify` v36 | first 13:57:19.5, **all six live 13:59:18** (`updated_at` of the last artifact 13:59:17.9) |
| Live artifact checksums == publisher records (`ops_edge_publish_log` 6 rows `deployed`, `docs/edge_publish_log/publish-log.jsonl`); `ops_detect_edge_bulk_deploy()` → 0 alerts | 14:00 |
| **Legacy acceptance deadline** (`WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL`, exact activation + 6 h; code ceiling 2026-12-09T00:00Z) | **2026-12-07T19:59:18Z** |
| Production negative probes (no booking, no charge): webhook GET wrong verify token 403; POST unsigned 403 `invalid_signature`; POST bad signature 403; forged v2 and legacy-shaped tokens → 401 on `guest-trip-status`, `guest-trip-action`, `guest-trip-realtime-session`, `whatsapp-booking-out-of-area-notify` (`INVALID_CONTINUATION_TOKEN`), `create-guest-payment-intent` (`INVALID_CONTINUATION_TOKEN`); typed test number + out-of-area pickup refused at the coverage gate before any session (`OUTSIDE_AREA`). DB after probes: 0 sessions, 0 trips, 0 new customers; 3 issuance rows all `website_phone_entry` for the operator's test number (cannot establish phone verification; expire 16:03 UTC; purged by cron after 7 days). | 14:01–14:04 |

R2 (shared signing material) → closed at 13:59:18 for all producers; legacy verification ends 19:59:18.
R3 (no revocation) → closed (issuance records, `jti`, revocation enforced by all five consumers).
R4 (signature-as-verification) → closed (`phoneVerified` requires inbound-WhatsApp issuance bound to the same customer).
End-of-window checks **passed** (observed 20:14:51–20:16:17 UTC; see migration report §7a): genuine stored legacy
token → 401 on all session consumers (pre-deadline baseline was 404 "No live booking" — signature accepted);
forged/expired legacy and v2 → 401; website-basis mint path alive (`OUTSIDE_AREA`); webhook unsigned → 403;
`WHATSAPP_CONTINUATION_LEGACY_VERIFY_UNTIL` unset 20:16:03–20:16:07 (count=1). Permanent remediation for the legacy
window is complete. Positive-path identity-binding acceptance remains open pending D1 Lovable Publish.

## 5d. First genuine production booking on the new architecture — MK-261207-001 (observed 15:52–16:10 UTC, read-only)

Full audit: `docs/whatsapp_continuation_token_v2_migration_2026-12-07.md` §8. Summary for the incident record:

- Genuine inbound Meta message 15:52:58 / 15:53:04 → signature verified by the v2 `whatsapp-webhook` artifact (unsigned
  and forged POSTs are refused 403, probed 14:02); authoritative issuance row `inbound_whatsapp_message`, `kid 7c6fe22e`,
  v2; link sent 15:53:06.
- Every token in the journey is v2 under the current key (`k2.7c6fe22e.`); **no legacy signing fallback was used**; the
  artifacts serving the trip are byte-identical (`ezbr_sha256`) to the published records; 0 legacy-format tokens exist.
- **R4 closure observed in production**: the customer typed a number that belongs to an existing ONECAB account without
  presenting a WhatsApp-issued token → `create-guest-payment-intent` refused it (409 `PHONE_ALREADY_REGISTERED`,
  `unverified_phone_existing_account`, 15:53:51.43). Before PR #153 this exact request would have booked under the
  existing account without proof (the vulnerability of this incident).
- The booking then proceeded as a website guest with a different, unregistered number: session 15:54:21, Revolut
  authorised 15:54:37, trip 15:54:38, accepted 15:54:51, completed 15:55:50, captured 15:55:51 (£5.00; commission 75p;
  driver net 425p). No genuine record was modified by this audit.
- Limitation: the inbound-WhatsApp **identity-binding path was not exercised** — the website never sent the WhatsApp-issued
  token (`onecab-premium-build` drops `continuation_token` whenever a phone is typed, and the phone field is mandatory;
  pre-existing since 2026-09-26). This is a *functional* regression for existing-account customers (they are now refused
  where they were previously — insecurely — accepted), not a security weakness; the fix is website-side (§8.4 D1) and
  the genuine positive-path acceptance test remains open until it is applied.
- Side findings, not WhatsApp-related: `ops_detect_missing_commissions` false positive for every completed card trip
  (D2, open alert 16:00:05 — commission is recorded); Management API `version` +1 for all 327 functions with unchanged
  artifacts (D3).
- Corrections (directive 17:00 UTC; details and timestamps in the migration report §8.5): D1 website fix committed
  `onecab-premium-build` `ec9d1f3` (token preserved through the mandatory phone field, released only when a different
  number is typed; no `PHONE_ALREADY_REGISTERED` bypass) — **awaiting owner Lovable Publish**, live artifact still
  pre-D1 at 20:16 (`WhatsAppBooking-C66Rp2Or.js`, marker absent); D2 migrations `20270310192000`/`20270310193000`
  applied 17:25:27/17:26:22 (payment-model SSOT classifier, 77/77 card trips `ok`, false-positive alert resolved with
  evidence, history intact); D3 migration `20270310194000` applied 17:33:50 (artifact/config-based deployment
  detection; live confirmation 18:22:44 — 327 counter-only, 0 alerts). Positive-path identity-binding acceptance
  remains open until D1 is published and exercised from a registered number. End-of-window completed §5c / §7a.

## 6. Residual risks

- R1 Unknown historical access (retention). Accept and record.
- R2 **Closed** at 13:59:18 (dedicated `WHATSAPP_CONTINUATION_SIGNING_KEY`; legacy verification ended 19:59:18;
  secret unset 20:16:07 — migration report §7a).
- R3 **Closed** (issuance records, `jti`, revocation enforced by all five consumers).
- R4 **Closed** (`phoneVerified` requires inbound-WhatsApp issuance bound to the same customer). Remaining gap: the
  website (D1) must be published so a genuine inbound link is actually sent to the backend; until then the binding
  path is fail-closed for existing accounts (`PHONE_ALREADY_REGISTERED`) but not yet positively exercised.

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
