# CU065 / MK-261128-003 — Customer notification regression audit (read-only)

**Mode:** Read-only · no implementation · no deploy  
**Date:** 2026-11-28 ~22:05Z (re-verified ~22:15Z)  
**Trip:** `MK-261128-003` / `9c2aa313-dd50-4936-bd95-1accf6a29a4b`  
**Customer:** CU065 Sophia Tagoe · `e6dac0bf-f57c-445d-adb9-26fcd0a2affc` · auth `7cae8830-6826-46b5-94d0-758898d75935`  
**Driver:** `c40dd8a6-f422-40bc-9534-bae7be88b93e`  
**Separate from:** SN1 (scheduled durable subset already shipped) · DT1  

---

## Executive verdict

Authoritative trip events for **en route, arrive, start, and complete all occurred**.  
**Live-trip Customer pushes are still waitUntil-only** (no durable ledger) — FCM outcomes are not recoverable from Postgres.

For this trip, after ~19:41Z CU065’s **`customer_push_tokens` row count is 0** while an active iOS device remains claimed — so arrive/start/complete notifies almost certainly hit **`no_tokens`**, even though `stop-workflow` waitUntil **did run** (proven by `ARRIVE_AT_PICKUP_TAPPED` / `START_TRIP_TAPPED` / `COMPLETE_TRIP_TAPPED` audit rows written in the same background block that awaits notify).

**`driver_approaching` and scheduled pre-pickup reminders have no Edge/SQL producers** (templates only) — not a waitUntil regression of a live path.

SN1 late-reconcile **did** send booking-confirm + marketplace preconfirm at **18:20Z** (`metadata.provider_sent_count=1`) — hours after Accept — proving a token existed then and was later absent.

**14-day system ledger** contains **zero** `driver_arrived` / `trip_started` / `trip_completed` rows — live-trip Customer notifies never enter `customer_trip_notification_deliveries` (class defect, not CU065-only).

---

## Lifecycle reconstruction (production)

| UTC | Authoritative event | Evidence |
|-----|---------------------|----------|
| 15:20:22 | Scheduled booking created | `trips.created_at` · `SERVICE_AREA_RESOLVED_FROM_PICKUP` |
| 16:51:10 | Marketplace preconfirm | `scheduled_accepted_at` · status `scheduled`→`accepted`→`scheduled` |
| 18:19–18:20 | SN1 reconcile backfill + FCM | `customer_trip_notification_deliveries` `sent`, `source=sn1_reconcile_missing_lifecycle_intents`, `provider_sent_count=1` (2 rows only for this trip) |
| 19:41:01–27 | Driver heading / en route (NRO activation) | Offer `10271df0-…` offered→accepted · `ride_accepted` · `trip_status_changed` → `en_route_to_pickup` |
| 19:41:30 | Customer device claim | `customer_active_devices.claimed_at` / `last_seen_at` (device `ios-630d7d…`) |
| 20:24:15 | Arrived pickup (manual) | `arrived_at` · evidence 49.1 m · `ARRIVE_AT_PICKUP_TAPPED` · stop-workflow 200 (~1850 ms) |
| 20:33:30 | Trip started | `started_at` · `START_TRIP_TAPPED` · stop-workflow 200 (~762 ms) |
| 21:08:56 | Trip completed | `completed_at` · evidence 21.4 m · `COMPLETE_TRIP_TAPPED` · stop-workflow 200 (~2519 ms) |

No intermediate-stop actions (single dropoff). No cancel/rematch.

---

## Notification correlation matrix (this trip)

| Customer notify | Trigger occurred? | Intent generated? | Durable ledger? | Worker / send | FCM accept? | Heads-up? |
|-----------------|-------------------|-------------------|-----------------|---------------|-------------|-----------|
| Scheduled booking confirmed | Yes (15:20) | **Not at booking** (pre-SN1 trigger). **Yes at 18:19 reconcile** | Yes (SN1) | Reclaim deliver 18:20 | **Yes (`sent`, sent=1)** | Unknown OS; late vs booking |
| Scheduled pre-pickup reminder | N/A | **No producer** | No | — | — | — |
| Driver preconfirm (marketplace) | Yes (16:51) | **Not at Accept** (pre-gap-close). **Yes at 18:19 reconcile** | Yes (SN1) | Reclaim 18:20 | **Yes (sent=1)** | Late vs Accept |
| Driver heading / en route | Yes (19:41) | Ephemeral only: **`accept-offer`** `scheduleAcceptOfferBackground` → `notifyCustomerTripLifecycle` (`driver_assigned`). Parallel non-durable path exists in `scheduled-checkin` (not the path that fired here) | **No** | waitUntil / no ledger | **Unproven** · tokens empty at audit | Reported missing |
| Driver approaching pickup | **No code path** | Never | No | Templates only | — | Missing by design (no producer) |
| Driver arrived (manual) | Yes (20:24) | waitUntil call (same block as audit) | **No** | waitUntil ran (**ARRIVE + PICKUP_WAITING audits**) → notify awaited | **Unproven** · **tokens=0** → likely `no_tokens` | Reported missing |
| Trip start | Yes (20:33) | waitUntil | **No** | waitUntil ran (`START_TRIP_TAPPED`) | Likely `no_tokens` | Reported missing |
| Intermediate stops | N/A (none) | — | — | — | — | — |
| Trip completed | Yes (21:08) | waitUntil | **No** | waitUntil ran (`COMPLETE_TRIP_TAPPED`) | Likely `no_tokens` | Reported missing |
| Traffic delay (#79A) | Not claimed for this trip | No row | Would be durable | — | — | — |

---

## Device / OTA / token (CU065)

| Field | Value |
|-------|--------|
| Platform | iOS |
| App / runtime | **1.0.7(32)** |
| Loaded OTA | `01a2213a-8b44-7b35-99ed-72d9361c2efa` = commit **`f88c593`** |
| Embedded | false |
| Capabilities | `live_trip_lock_screen_v1` |
| Device | `ios-630d7d9237dc037c03409a1259945ea8` |
| Device claim / last_seen | **2026-11-28 19:41:30Z** (same minute as en route) |
| `customer_push_tokens` for user | **0 rows** (re-read 2026-11-28 ~22:15Z) |
| `push_tokens` for user | **0 rows** |
| System-wide `customer_push_tokens` | 45 (29 iOS / 16 Android) — population healthy; **this user empty** |

**Implication:** `claim-device` deletes all push tokens when `device_changed` (same-device reclaim preserves). CU065 shows claimed device at en-route time with **no** token rows afterward. SN1 `provider_sent_count=1` at 18:20 proves a token **existed earlier the same day**. Token history is not retained — cannot prove exact wipe time between 18:20 and arrive/start/complete.

iOS interruption levels (backend SSOT): `driver_assigned` / en-route copy = **active**; `driver_arrived` / `trip_started` = **time-sensitive**. Presentation failure alone cannot explain zero ledger + empty tokens.

Historical CU065 completed scheduled trips (MK-261127-004, MK-261126-008, …) also have **no** live-trip ledger rows — prior “success” heads-ups were best-effort waitUntil when a token happened to be present, not a durable workflow.

---

## Code-level root causes (confirmed)

### A. Live-trip notifies are non-durable (class defect — instant + scheduled)

Producers (waitUntil / no ledger):

- En route (this trip): `accept-offer/index.ts` → `scheduleAcceptOfferBackground` → `notifyCustomerTripLifecycle` (`driver_assigned`)
- En route (alternate scheduled ack): `scheduled-checkin/index.ts` → awaited on HTTP path but **still no ledger**
- Arrived / start / stops / complete: `stop-workflow/index.ts` → `scheduleEdgeBackground` (= `EdgeRuntime.waitUntil`) → `notifyCustomerTripLifecycle`
- Instant assign / rematch cancel: similar fire-and-forget patterns

Contrast SN1 durable: booking confirm, marketplace accept, cancel rematch, convert, #79A traffic_delay.

**Effect:** No `customer_trip_notification_deliveries` row → cannot reclaim, cannot prove FCM accept vs `no_tokens` vs crash after audit.

### B. Token bind gap after device claim (CU065-specific amplifier)

`claim-device` wipes tokens on device change; Customer must re-register. CU065 shows claimed device with **zero** tokens → arrive/start/complete fail closed at token resolve → `no_tokens`.

Related open item: **CU065** unexpected sign-out / session recovery (may clear or skip bind).

### C. Missing producers (not waitUntil regressions)

1. **`driver_approaching`** — maps/copy/channel exist in `send-trip-notification` / `customerTripLifecycleNotify`; **zero callers** in Edge/SQL. Owner memory of “approaching” may be `driver_arrived` / in-app UI / older build.
2. **Scheduled pre-pickup reminders** — no Customer push producer found.

### D. Pre-SN1 Accept gap on this trip (already closed for future)

Accept 16:51 was before SN1 gap-close `b50dd7e5`. Intent only appeared via reconcile at 18:19. Future Accepts persist intent in-txn.

---

## Instant vs Android scope

| Surface | Finding |
|---------|---------|
| Instant journeys | Same `stop-workflow` waitUntil pattern for arrived/start/stops/complete — **same durability gap** |
| Scheduled activation | Extra `accept-offer` / `scheduled-checkin` en-route notify — also non-durable |
| iOS / Android | Backend channel/priority differ; durability defect is **platform-agnostic**. CU065 sample is iOS; Android shares producers |

---

## Permanent correction proposal (Owner approval required — do not implement yet)

Track as **CN1** (Customer live-lifecycle notify durability), separate from SN1/DT1/CU065.

### CN1 — Extend SN1 durability to live-trip Customer lifecycle

1. **Atomic intent** (same DB txn as authoritative mutation, or post-commit outbox with reconcile):  
   - `driver_en_route` / activation accept / scheduled checkin  
   - `driver_arrived`  
   - `trip_started`  
   - `intermediate_stop_arrived` / `next_leg_started`  
   - `trip_completed`  
   Reuse `customer_trip_notification_deliveries` + UNIQUE `notification_id` + pending→sending→sent|skipped|failed|ambiguous.
2. **Async FCM** only after durable pending (waitUntil/cron reclaim) — keep Driver/stop HTTP latency.  
3. **Anti-stale** (trip status / passenger bind / generation).  
4. **No historical backfill spam** for old completed trips.  
5. **Observability:** settle `no_tokens` as skipped with reason; never invent heads-up.  
6. **Do not** change wording, reminder timing, proximity thresholds, preferences, trip/payment/waiting/dispatch rules.  
7. **Do not** add GPS polling or duplicate emits.

### CN2 — `driver_approaching` product decision (separate)

Either: implement a single proximity-gated producer with durable intent **or** remove/relabel unused templates so ops/Customer expectations match code. Requires explicit product thresholds (no speculative GPS churn).

### CN3 — Scheduled reminder product decision (separate)

Confirm whether Customer pre-pickup reminders are required; if yes, durable producer with existing timing policy; if no, document as non-feature.

### CU065 follow-on (existing)

Ensure post-`claim-device` / session restore **always** rebinds FCM into `customer_push_tokens` before relying on lifecycle pushes; alert when active device exists with zero tokens.

---

## What this audit does **not** claim

- That iOS Focus/permission alone blocked arrive (tokens empty is sufficient).  
- That SN1 broke live-trip notifies (they were never SN1).  
- That approaching was deleted in a recent optimisation (no producer found in current tree).  
- That en-route used `scheduled-checkin` on this trip (audit proves **NRO `accept-offer`**).

---

## Register recommendation

Add **CN1** (mandatory durability for live Customer lifecycle pushes).  
Keep **CN2** / **CN3** as product-gated follow-ons.  
Keep **CU065** open (token/session).  
**SN1** remains open for natural scheduled evidence.  
**Seven-day window unstarted.**
