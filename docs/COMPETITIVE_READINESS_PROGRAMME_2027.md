# ONECAB Competitive Readiness Programme 2027

**Market focus:** Milton Keynes first, then expansion.  
**Target competitive readiness:** **1 February 2027**  
**Benchmarks:** Uber + Bolt (public documentation + legitimate physical-device testing only)  
**SSOT register:** this document  
**Last updated:** 2026-12-13 (08:30 UTC)

Pointers:

- Customer live-location architecture: `onecab-customer-native/docs/MK-261208-004_UBER_LEVEL_CUSTOMER_LIVE_LOCATION_ARCHITECTURE.md`
- Driver pointer: `onecab-driver-native/docs/MK-261208-004_CUSTOMER_LIVE_LOCATION_ARCHITECTURE_POINTER.md`
- **Fare negotiation business policy SSOT:** §6.5 below (+ lock tests `fareNegotiationBusinessPolicyLock.test.ts`)

---

## 1. Charter

ONECAB will compete directly with Uber and Bolt on reliability, speed, and trust — not by cloning UI chrome.

Every engineering decision must prioritise:

1. Highest safely achievable application performance  
2. Sub-second responsiveness for critical workflows wherever technically achievable  
3. Reliable instant and scheduled dispatch  
4. Immediate actionable ride-offer presentation  
5. Accurate live driver and customer locations  
6. Automatic recovery without application restarts  
7. Smooth, accurate navigation  
8. Reliable payment processing  
9. Consistent authoritative state management  
10. Long-session memory stability  
11. Minimal battery consumption  
12. Efficient backend resource utilisation  
13. Professional, intuitive Customer and Driver experiences  
14. Privacy, security, and regulatory compliance  

**Hard rules**

- Prioritise **existing critical defects** before optional new features.  
- Every improvement: **permanent**, **measurable**, **regression-tested**, compatible with production architecture.  
- No speculative fixes, artificial delays, uncontrolled retries, or cosmetic workarounds.  
- Production OTA / native store submission / new background location permissions: **owner approval only**.

---

## 2. Benchmark methodology

| Layer | Method | Cadence |
|---|---|---|
| Public feature parity | Uber/Bolt help centres, driver partner pages, privacy notices | Monthly refresh |
| Physical UX/perf | Side-by-side MK devices: ONECAB vs Uber vs Bolt on same routes/times where accounts allow | Per P0 close + monthly |
| Latency | Instrument ONECAB critical paths; competitor timings are stopwatch/screen-record only (no reverse engineering) | Per release gate |
| Reliability | Production incident codes (`MK-*`), diagnostics tables, Sentry | Continuous |
| Admin / Corporate / Guest | Feature matrix vs publicly known fleet/enterprise offerings | Quarterly |

**Critical ONECAB latency targets (healthy network)**

| Workflow | Target |
|---|---|
| Notification → actionable offer card | &lt; 1 s |
| Accept / Decline tap → interactive response | &lt; 1 s |
| Customer GPS publish → Driver marker (Realtime) | &lt; 1 s |
| Book → searching UI authoritative | &lt; 1 s perceived |
| Payment capture / fail feedback | &lt; 2 s perceived |

Measured p50 / p95 / p99 columns in the register stay **OPEN** until physical samples exist.

---

## 3. Differentiation opportunities (do not merely copy)

| Opportunity | Why ONECAB can be better |
|---|---|
| Privacy-first contact | Call-in-app / masked dial without exposing personal numbers (already taboo-locked) |
| Scheduled JIT honesty | Explicit departure ack + transparent recovery vs opaque “be online” timers |
| Admin-remappable alert sounds | Operators control audible identity without waiting for app store cycles |
| Revolut-native payments | Incremental auth primary; clear fail/closed UX without Stripe theatre |
| Proximity-window live share | Uber-like near-pickup share (≤1127 m display) without all-day tracking |
| Document gating clarity | Home banners vs trapping onboarding; eligibility SSOT |
| Single-device session | One account / one active device with clear replacement UX |

---

## 4. Competitive readiness register

Status legend: `OPEN` · `IN_PROGRESS` · `CODE_READY` · `OTA_PENDING` · `PHYSICAL_OPEN` · `PASS` · `BLOCKED`

Priority: `P0` critical defect / readiness blocker · `P1` strong parity · `P2` differentiator / polish

### 4.1 Customer

| ID | Gap (vs Uber/Bolt / ONECAB bar) | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| C-LOC-01 | Live pickup share unreliable when app backgrounded / locked (MK-261208-001/004) | P0 | Phase A FG recovery OTA live (`01a25292` Customer / `01a265d3` Driver); **MK-261211-003 (2026-12-11): `FOREGROUND_PHYSICAL_VERIFIED`** — green pulsing Customer marker physically confirmed with screenshot (`accuracy = 12.5 m`, `age = 5.3 s`, ~`9 m` from pickup, clean removal at trip start/completion); local Driver stale-channel + Customer Phase C native binary gate committed | **FOREGROUND_PHYSICAL_VERIFIED** (MK-261211-003); locked-phone Phase C remains **PHYSICAL_OPEN** | Single-trip genuine `MK-261211-003`: `customer_gps_to_marker = 478 ms` (not p95/p99); 14d prod (n=5): p50 1,290 ms / p95 3,882 ms / p99 4,321 ms |
| C-LOC-02 | No Uber-like pause/settings control for “share with driver” | P1 | In-trip + Privacy & Security controls | CODE committed (Phase B) | PHYSICAL_OPEN |
| C-LOC-03 | No proximity/ETA arm window (risk of long-approach publish / battery) | P1 | Arm ≤3 min ETA or 2 km buffer outside 1127 m | CODE committed (Phase B) | PHYSICAL_OPEN |
| C-BOOK-01 | Finding / assigned map reliability on Samsung + booking confirmation latency | P0 | Preserve samsung flash / book-sequence / pin-framing locks; **local `create-trip-after-payment` P0 optimisation**: parallelised 3 serial pre-flight reads (`identity`, `service_areas`, `gateway`) in `Promise.all` (pending Edge deploy approval) | CODE_READY (locks PASS; Edge deploy gated) | 14d prod: `edge_create_trip_after_payment` (n=47) p50 1,649 ms / p95 5,074 ms / p99 25,400 ms; `customer_booking_to_active_screen` (n=45) p50 13,490 ms / p95 27,406 ms / p99 42,703 ms; `MK-261211-003` ONECAB processing = `3,208 ms` (excl. `8,801 ms` Google Pay UI) |
| C-PAY-01 | Payment hold / capture clarity under fare change + Google Pay preauth bind reliability | P0 | Revolut incremental auth SSOT; no Stripe; **MK-261211-003 (2026-12-11): normal Google Pay booking and capture path = `GENUINE_PRODUCTION_VERIFIED`** (`create-preauth-payment-intent` v563 → `create-trip-after-payment` v565 → `finalize-trip-and-capture` v593; `480p` authorised & `FULLY_CAPTURED`, `FINANCIAL_COMPLETION`, `INV-261211-002` `FULLY_PAID`, `+408p` net earnings, 0 duplicates/orphans/recovery). **Decline, abandonment, alternative payment selection & exceptional recovery remain OPEN** | **GENUINE_PRODUCTION_VERIFIED** (normal GPay booking & capture); exceptional recovery **OPEN** | `MK-261211-003` single-trip: preauth `856 ms`, confirm `684 ms`, create-trip `1,090 ms` (not p95/p99) |
| C-NOTIF-01 | Heads-up / alert sound Admin remaps | P1 | Admin-authoritative channels; **MK-261211-003 (2026-12-11): observed audible alerts & heads-up notifications (`driver_assigned`, `driver_arrived`, `trip_started`, `trip_completed`; 1 attempt each, 0 duplicates) = `PHYSICAL_VERIFIED`**; remaining untested events & platform/background combinations remain **OPEN** | **PHYSICAL_VERIFIED** (observed events); full sound matrix **OPEN** | `MK-261211-003`: 4/4 lifecycle deliveries `attempts = 1`, `status = sent` |
| C-OTA-01 | Cold-start-only OTA adoption lag | P1 | Cold-start-only lock preserved; verified `CustomerOtaPendingNoticeHost` & `DriverOtaPendingNoticeHost` read `Updates.useUpdates().downloadedUpdate?.manifest` (**pending** update `otaCritical`, never `currentlyRunning`); live `u.expo.dev` manifests confirm `otaCritical: true` on Customer `cb4be33` and Driver `894aec2` | OTA_PUBLISHED (metadata verified) | Driver `894aec2`: 2 active; Customer `cb4be33`: 0 active; **PHYSICAL_OPEN** |
| C-SDK-01 | Apple **ITMS-90725**: uploads from **April 2027** require **iOS 27 SDK / Xcode 27+** (Customer **1.0.9(36)** warned — built on iOS **26.5** SDK) | P0 | Isolated EAS Xcode 27 preview → Scene lifecycle already present → prefer SDK 58 **or** SDK 57 ≥57.0.23 path; **no production rebuild solely for this warning**; plan SSOT `onecab-customer-native/docs/APPLE_IOS27_SDK_COMPLIANCE_PLAN_2027.md` | **OPEN** (plan recorded); current store train continues on 26.5 SDK | Deadline **before 1 Feb 2027** readiness; enforcement April 2027 |

### 4.2 Driver

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| D-OFF-01 | Offer card lag after heads-up (MK-261208-003) + accept RTT | P0 | Provisional card + authoritative Accept + ghost RT repair; **MK-261211-003 genuine single-trip sub-second achievements** (not p95/p99): `driver_offer_resume_to_card = 49 ms`, `driver_accept_ride = 806 ms`, `driver_arrive_pickup = 966 ms`, `driver_complete_to_rate_passenger = 913 ms` (Atomic Complete Trip v736 RPC = `150 ms`), `driver_rating_to_home = 148 ms`, `customer_rate_to_home = 308 ms` | **PHYSICAL_VERIFIED (single-trip sub-second)**; p95/p99 optimisation **IN_PROGRESS** | 14d prod: `driver_offer_receive_to_card` (n=58) p50 345 ms / p95 755 ms / p99 13,989 ms; `driver_accept_ride` (n=26) p50 1,820 ms / p95 2,386 ms / p99 3,479 ms; `driver_arrive_pickup` (n=27) p50 1,437 ms / p95 2,913 ms / p99 4,646 ms; `driver_start_trip` (n=23) p50 764 ms / p95 3,224 ms / p99 9,640 ms; `driver_complete_to_rate_passenger` (n=25) p50 1,381 ms / p95 8,486 ms / p99 33,587 ms |
| D-OFF-02 | Accept stuck disabled on provisional / lock-screen | P0 | Card + lock-screen Accept gates | CODE `7392a6e` / cherry-pick | `driver_accept_tap_to_feedback` p50 0 ms; **PHYSICAL_OPEN** |
| D-JOB-01 | Scheduled Jobs list flicker / multi refresh owners | P0 | Single soft-refresh SSOT | CODE on compat OTA | 14d prod `driver_scheduled_accept` (n=13) p50 1,322 ms / p95 2,215 ms / p99 2,243 ms; **PHYSICAL_OPEN** |
| D-LOC-01 | Customer green marker missing / latency (consume side) | P0 | **MK-261211-003: `FOREGROUND_PHYSICAL_VERIFIED`** — green Customer marker appeared & pulsed (`customer_gps_to_marker = 478 ms`, single-trip genuine measurement, not p95/p99); stationary, background & locked-phone scenarios remain **PHYSICAL_OPEN** | **FOREGROUND_PHYSICAL_VERIFIED** (MK-261211-003); background/stationary **PHYSICAL_OPEN** | `MK-261211-003` single-trip: `478 ms`; 14d prod (n=5): p50 1,290 ms / p95 3,882 ms / p99 4,321 ms |
| D-NAV-01 | Roundabout hold / camera ViewTag safety + collapsible active-trip card + **MK-261211-003 P0 missing blue route, waiting-countdown wrap & lost-response action recovery** | P0 | Waiting-time single-line layout (`b5b6565`), bounded single-flight automatic route recovery + exhausted recovery affordance + Mapbox layer-query visibility check, authoritative lost-response reconciliation across all 8 Driver actions, and `roundaboutIndicatorLock.test.ts` geometry-aware alignment | CODE_READY (safety gates & compatible OTA in progress) | Physical verification of route recovery, lost-response recovery & roundabout exits **PHYSICAL_OPEN** |
| D-MEM-01 | Long-session / cached CPU (worklets idle frame) | P0 | Worklets idle frame-loop lock — never soften | PASS (lock) | Endurance PHYSICAL_OPEN |
| D-AUTH-01 | False sign-out / device replacement UX | P0 | Single-device session lock | POLICY_LOCKED | PHYSICAL_OPEN |
| D-DOC-01 | Document gate spin / soft-blocker UX | P0 | Document gating lock | POLICY_LOCKED | — |
| D-HEAT-01 | No Uber/Bolt-style demand heatmap | P2 | Optional later; not before P0s | OPEN | — |
| D-DEST-01 | Destination filter / destination mode | P2 | Optional later | OPEN | — |
| D-EARN-01 | Earnings goals / quests UX depth | P2 | Wallet exists; deepen after P0 | OPEN | — |
| D-SDK-01 | Same Apple **iOS 27 SDK / Xcode 27** upload floor (April 2027); Driver Expo **57.0.7** behind Customer | P0 | Align Driver Expo patch / SDK 58 plan with Customer; isolated `ios-sdk27-preview` EAS profile; SceneDelegate already present; no production SDK-only submit without approval | **OPEN** (shared plan with C-SDK-01) | Before **1 Feb 2027** |

### 4.3 Dispatch / Backend (Admin-adjacent)

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| B-DISP-01 | Wave TTL vs search-window clarity (MK-261209-001 45 s verification) | P1 | **Verified authoritative in `dispatch_settings` (all 4 rows identical):** `max_driver_find_time_minutes = 6` (6-minute total search TTL across rounds/waves), `wave1_offer_expiry_seconds = 45`, `wave2_offer_expiry_seconds = 30`, `wave3_offer_expiry_seconds = 30` (`wave1=11, wave2=14, wave3=18`, 3 waves/round). 45 s on Wave 1 is approved per-wave expiry, not a change to the 6-minute booking TTL. No policy altered | VERIFIED_LOCKED | 4/4 `dispatch_settings` rows verified 2026-12-09 |
| B-JIT-01 | Scheduled exclusive activation two-step race & full 45s countdown | P0 | **Audit of v687 confirmed two-step race:** `ride_offers` `AFTER INSERT` push/audit triggers (`tr_send_push_on_ride_offer_insert`) + Realtime fire BEFORE Step 2 alignment `UPDATE` (unchecked error) and Step 3 `trips` CAS. **Permanent atomic DB RPC prepared locally** (`20261209170000_arm_scheduled_exclusive_activation_atomic_rpc.sql` + `runConfirmedJitActivationPass.ts` caller with safe fallback): locks `trips FOR UPDATE` first, stamps single Postgres `clock_timestamp()`, arms `trips` + inserts `ride_offers` atomically | CODE_READY (migration + Edge deploy pending separate approval); v687 live (0 activations since 14:58Z) | Post-v687 / post-atomic genuine activation **PHYSICAL_OPEN** |
| B-RT-01 | Ghost Realtime SUBSCRIBED | P0 | Never-delivered + push force repair | CODE Driver | PHYSICAL_OPEN |
| B-PAY-01 | Capture / incremental auth edge cases | P0 | Revolut SSOT locks | CODE | PHYSICAL_OPEN |
| B-CPU-01 | Shared CPU pressure from `restore-active-trip` & `expire-offers` | P0 | Audit hot paths: `edge_restore_active_trip` highest volume (n=17,242, p50 318 ms, p95 1.25 s); `edge_expire_offers` heavy tail (n=113, p50 10.56 s, p95 66.47 s, p99 157.61 s) | AUDIT_IN_PROGRESS | 30d production baselines recorded 2026-12-09 |
| B-NEG-01 | Fare negotiation: Customer decline of Driver £Y presented as premature rebroadcast; binding £Z>X rematch could settle at £X | P0 | Permanent policy SSOT §7.1; stamp `declined_customer_awaiting_driver` to Customer; bind rematch gross to £Z; guard legacy `accept-trip` | **CODE_READY** (local repairs + locks; **Edge / SQL / Customer OTA deploy gated**) | MK-261212-001: backend held second chance (`broadcast` paused) while Customer UI fell to Searching; Z>X confirmed in live `commit_negotiation_fare`/`accept_ride_offer_core` |

### 4.4 Admin

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| A-OPS-01 | Roles/permissions Stage 2 | P1 | Per admin roadmap | BLOCKED on owner review | — |
| A-DOC-01 | Chrome-blocked document preview | P1 | Per admin roadmap | OPEN | — |
| A-ALERT-01 | Alert sound remap latency / device sync | P1 | Admin→Driver OS lock | CODE | PHYSICAL_OPEN |
| A-DISP-01 | Live dispatch observability for MK readiness | P1 | Operator dashboards for offer/JIT/live-loc health | OPEN | — |

### 4.5 Corporate

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| CORP-01 | Enterprise booking / billing parity vs Uber for Business | P2 | Scope after MK consumer P0s | OPEN | — |
| CORP-02 | Centralised ride policy / spend controls | P2 | Product definition needed | OPEN | — |

### 4.6 Guest / unauthenticated

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| GUEST-01 | Guest booking / fare preview without account friction | P2 | Define Guest surface vs full Customer | OPEN | — |
| GUEST-02 | WhatsApp / deep-link continuation security | P1 | Token / auth hardening (recent security docs) | IN_PROGRESS | — |

---

## 5. Priority stack to 1 Feb 2027 (execution order)

1. **Physical verification of Phase A OTAs** — Customer FG recovery + Driver marker/pulse; record adoption + p50/p95/p99; do not declare C-LOC-01 resolved without devices.  
2. **Physical verification of Phase B/C** — arm window, controls, open-app prompt, locked-phone share on local native builds (store submit still gated).  
3. **Scheduled JIT / Realtime ghost class** — zero presentation-miss / silent exclude in MK.  
4. **Payment capture reliability** — Revolut path, no Stripe.  
5. **Navigation + long-session endurance** — Mapbox cost/CPU within locks.  
6. **Admin ops observability** for MK competitive ops.  
7. **Apple iOS 27 SDK / Xcode 27 compliance (C-SDK-01 / D-SDK-01)** — isolated preview builds before April 2027 upload floor; complete readiness **before 1 Feb 2027**; no SDK-only production submit without approval.  
8. **P2 differentiators** (heatmap, destination mode, Corporate/Guest) only after P0/P1 PASS.  
9. **Phase D** remains assessment only unless separately approved.

---

## 6. Register maintenance

- Owner or programme lead updates **Impl status** and **Measured** when evidence lands (commit SHA, OTA IDs, p50/p95/p99).  
- New production incidents get a row within 24 h of triage.  
- Do not mark `PASS` without physical-device evidence for latency/reliability claims.  
- Repo pointers must stay 1:1 with this SSOT; avoid duplicate competing registers.

---

## 6.5 Authoritative fare negotiation business policy (permanent SSOT)

**Recorded:** 2026-12-13 · **Register:** B-NEG-01 · **Deploy:** local CODE_READY only (no production Edge / SQL / OTA without separate approval). Customer B2 remains **10%**; Customer release freeze unchanged.

Notation: original fare = **£X** · Driver proposed = **£Y** · Customer counteroffer = **£Z**.

### Rules

1. **Driver → Customer offer (£Y)**
   - Customer accepts → final = £Y; assign under existing payment safeguards.
   - Customer rejects → applicable fare reverts to £X; Driver keeps the protected final opportunity to accept £X; Customer remains on the **declined-offer countdown**; **no premature rebroadcast**.
   - Driver then accepts £X → final = £X; assign; no rebroadcast.
   - Driver declines £X or the protected window expires → close negotiation; rebroadcast at £X.
   - Customer ignores / £Y expires → revert to £X; resume dispatch only when the authoritative lifecycle permits; do not bypass any remaining protected response opportunity.

2. **Customer → Driver counteroffer (£Z)**
   - Driver accepts → final = £Z; assign.
   - Driver rejects / ignores / counter expires → applicable fare remains £Z; rebroadcast at £Z.
   - £Z is **binding** once validly submitted (subject to payment authorisation / financial safeguards).

3. **Golden rules**
   - Driver offer is **not** binding until the Customer accepts it.
   - Customer counteroffer **is** binding once validly submitted.
   - Fare rejection ≠ dispatch termination.
   - A fare change must never independently trigger rebroadcasting while a protected negotiation response remains pending.
   - Neither app may independently initiate rebroadcast based solely on a fare rejection or local countdown expiry.

4. **Financial distinctions (must not be collapsed)**
   - Original fare · Proposed Driver fare · Binding Customer counteroffer · Applicable dispatch fare · Accepted final fare.
   - Do not capture an unaccepted Driver-proposed fare.
   - Do not revert a binding Customer counteroffer to the original fare merely because a Driver rejects it.
   - No duplicate authorisation, capture, or earnings operations.

### Authoritative owners

| Concern | Owner |
|---|---|
| Timeout / grace expiry | `expire-offers` only |
| Customer ACCEPT / DECLINE / COUNTER | `customer-fare-decision` |
| Driver propose £Y | `driver-fare-offer` |
| Driver accept/decline £X or £Z | `driver-fare-final` |
| Rematch after terminal negotiation failure | `finalize_negotiation_failure` → `auto-dispatch` (`force_rebroadcast`) |
| Customer negotiation presentation | `trips.customer_negotiation_view` via `buildCustomerNegotiationView` (includes `declined_customer_awaiting_driver`) |
| Rebroadcast gate while live negotiation | `rebroadcastPolicy` + `broadcast_enabled=false` / `NEGOTIATION_IN_PROGRESS` |

### Lock tests

- Backend: `supabase/tests/_shared/fareNegotiationBusinessPolicyLock.test.ts`, `driverSecondChanceOriginalFareLock.test.ts`
- Customer: `src/features/booking/lib/fareNegotiationBusinessPolicyLock.test.ts`
- SQL (deploy-gated): `supabase/migrations/20270313120000_fare_negotiation_binding_counter_rebroadcast_gross.sql`

---

## 7. Immediate next approvals needed

| Ask | Why |
|---|---|
| ~~Compatible Customer OTA (`fb3f22d` lineage)~~ | **Published** Phase A — adoption PHYSICAL_OPEN |
| ~~Compatible Driver OTA (`8fcba36` / `bf648c0` compat)~~ | **Published** Phase A — adoption PHYSICAL_OPEN |
| Further Customer OTA for Phase B (JS) after device smoke | Ship arm/controls without waiting for store native |
| Customer native App Store / Play submission for Phase C | Background continuation binaries |
| Confirm prior offer/jobs OTA adoption on MK devices | Close D-OFF / D-JOB physical |
| Phase B product sign-off (arm window + share controls) | Uber-parity without native yet |
| Phase C native Customer rebuild (when approved) | Locked-phone share |

---

---

## 8. Post-OTA Verification, Scheduled Trip Protection & Readiness Audit (2026-12-11 21:35 UTC)

- **Driver OTA `96cecc3` Adoption (`driver_active_devices` SSOT):**
  - **PUBLISHED** across all 6 production runtimes (`OTA_CRITICAL=1`, cold-start-only activation preserved).
  - **ADOPTED** on 2 live production devices: `MK0007` (`ios`, `1.0.6(4)`, `01a266fd-7170-7b6a-882f-2e060772cbb7`, cold start `548 ms` at `21:31:11Z`) and `MK0006` (`android`, `1.0.7(67)`, `01a266fb-ff12-785c-a41e-05fa38199824`, cold starts `569 ms` / `548 ms` at `21:30:37Z`–`21:31:23Z`).
  - **PENDING / NOT YET ADOPTED:** `MK0015`, `MK0010`, `MK0016`, `MK0012` (iOS `1.0.6(4)` on prior OTAs); Samsung A16 not yet seen in Dec telemetry.
  - **GENUINE_PRODUCTION_VERIFIED:** `OPEN` (0 genuine trips completed on `96cecc3` yet).
- **Scheduled Trip `MK-261211-002` Pre-Activation Read-Only Audit (`2026-12-12 06:45 AM GMT`, untouched):**
  - `trips.id = 71922f82-054d-48e5-9349-f576f381de83`, `status = 'scheduled'`, unassigned (`driver_id = null`, broadcast `19:54:41Z`), Apple Pay `£32.55` authorised (`payment_authorised`, `authorised_amount_pence = 3255`, Revolut order `6b1c54ee-378e-a895-a855-7b3d35c0b28d`, created `19:54:22Z`, well inside 7-day capture window), `scheduled_rides_enabled = true`, `wave1_offer_expiry_seconds = 45`, `max_driver_find_time_minutes = 6`, Driver & Customer notification sound mappings active.
- **Authoritative Action Recovery Hardening (Driver + Customer — local, committed, pending future approved release):**
  - Driver `authoritativeActionRecovery.ts`: added monotonic `driverSessionEpoch` (auto-invalidates on sign-out / account switch), per-entity generation superseding (`markAuthoritativeLifecycleSuperseded` / `supersedeOtherTripReconciliations` + `useActiveTripStore` progression watcher), `AppState` `'active'` foreground-resume flush, and single-flight inline deduplication for duplicate taps; all 9 exceptional scenarios locked by `authoritativeActionRecovery.test.ts` (170 suites / 1,385 tests PASS, `tsc` 0 errors).
  - Customer `activeTripClient.ts`: added read-only `restore-active-trip` lost-response reconciliation inside `cancelTrip` on transport/5xx ambiguity (zero duplicate POSTs, never fabricates success while still active or offline; locked in `activeTripClient.test.ts`).
- **Forensic Decoding of Extreme Historical p99 Outliers (Shared CPU Performance Programme):**
  - `driver_offer_receive_to_card` p99 `13,989 ms`: single pre-release row (`2026-11-29`, `30,818 ms`, old OTA `01a22419`); since Dec 1 all healthy samples `<= 788 ms` (`3` `fetch_miss` = `4.9%`).
  - `driver_start_trip` p99 `9,640 ms`: single mobile transport stall (`2026-11-28`, `11,417 ms`, `edge_server_ms = 756 ms`, `edge_ttfb_ms = 10,945 ms`, old OTA `01a222f7`); Dec 6–11 healthy samples `532–963 ms` (`2` `edge_network` = `8.0%`).
  - `driver_complete_to_rate_passenger` p99 `33,587 ms` & `driver_rating_to_home` p99 `39,534 ms`: both driven by a single 27-Nov mobile network-stall trip `500093af` (`41,124 ms` / `50,580 ms`, old OTA `01a21d8f`, `settlement_ms = 357 ms`). Excluding that single 14d-aged trip: `driver_rating_to_home` (`n=22`) p50 `216 ms` / p99 `360 ms` / max `372 ms`; `driver_complete_to_rate_passenger` (`n=24`) p50 `1,359 ms` / p95 `3,504 ms` / post-v736 `MK-261211-003` `913 ms`.
  - `edge_create_trip_after_payment` p99 `25,400 ms`: two `2026-11-29` Edge cold-start spikes (`29,143 ms` HTTP 200 + `21,007 ms` HTTP 500 `BOOKING_FAILED_PREAUTH_REVERSED`, both `cold_start_hint = true`).
- **Set-Based Dispatch Eligibility Draft (`DRAFT_set_based_driver_eligibility_v1.sql` — REVIEW ONLY, NOT APPLIED):**
  - Upgraded with inlined set-based `vehicles` lateral JOIN (`vehicles_one_current_per_driver`): **18/18 exact scalar-vs-batch parity (`0` mismatches)**, **9.66× faster** (`37.122 ms → 3.842 ms` on 18 drivers) and **30.38× faster** (`101.951 ms → 3.356 ms` on 100-row candidate pool), 4 Postgres callers + security boundary + rollback plan documented for separate approval.
- **Sentry & Sourcemap Archival:**
  - Verified `96cecc3` `.hbc.map` files were NOT archived on the compat branch and are NOT retrievable from EAS (no approximate sourcemaps fabricated). Permanent `otaSourcemapArchiveLock.test.ts` added on Driver `master`. `SENTRY_AUTH_TOKEN` + native iOS dSYMs remain blocked on credentials.

---

## 9. MK-261211-002 P0 Incident Audit (2026-12-12)

### Genuine trip lifecycle (read-only production evidence)

| Event | Timestamp (UTC) | Evidence |
|---|---|---|
| Booking created / broadcast | 2026-12-11 19:54:41Z | `trips.created_at` / `scheduled_broadcast_at` |
| Apple Pay authorised £32.55 | 2026-12-11 19:54:44Z | `payment_sessions.authorised_at`, Revolut `6b1c54ee…` |
| Marketplace accept (confirmed driver MK0007) | 2026-12-12 05:31:09Z | `scheduled_accepted_at` |
| Exclusive activation arm + 45s offer | 2026-12-12 06:23:02.280Z → expires 06:23:47.280Z | `ride_offers.offered_at` / `expires_at` (exactly 45s) |
| Offer delivered + ACK (poll) | 2026-12-12 06:23:03.132Z | `delivered_at` = `ack_at`, `delivery_method=poll` |
| Departure ACK → Heading to Pickup | 2026-12-12 06:23:12.346Z | `scheduled_ack_acknowledged_at`, `scheduled_jit_activated_at`, source `departure_ack` |
| Arrive pickup | 2026-12-12 06:32:24.663Z | `pickup_arrived_at`; perf `driver_arrive_pickup` 951 ms |
| Start Trip | 2026-12-12 06:44:03.458Z | `started_at`; perf `driver_start_trip` 772 ms |
| Complete Trip | 2026-12-12 07:22:17.716Z | `completed_at`; Complete-to-Rate 913 ms; Rating-to-Home 151 ms (07:22:22Z) |
| Capture £32.55 + wallet net £27.67 | 2026-12-12 07:42:19–20Z | `payment_sessions.captured_at`, `TRIP_EARNING_NET` 2767p; invoice `INV-261212-001` |

**Driver device:** MK0007 / iOS / runtime `1.0.6(4)` / loaded OTA **`01a266fd-7170-7b6a-882f-2e060772cbb7`** (`96cecc3`) — confirmed by Sentry DRIVER-APP-P + `driver_active_devices` + perf events.  
**Customer:** iOS journey telemetry on OTA `01a2605b-7caa-700e-b0ed-9777d575f377`.

### Owner physical observations (not DB-verifiable alone)

- 06:24 GMT: “Rerouting…” + missing blue route while ETA 13 min / 5.0 mi still shown — **CONFIRMED owner observation**; route milestones were logger-only (not in `app_performance_events`), so Directions/reroute trigger timeline cannot be reconstructed from DB alone.
- 07:00 GMT: “10 yd — Roundabout — continue straight” without exit number / unclear icon — **CONFIRMED owner observation**.

### Local repairs prepared (Driver `master`, pending separate OTA approval)

1. **False reroute hardening:** soft-only evidence now requires sustained duration (`softMinDurationMs=3500`) + raised `minSamples=4`; soft XT ignored while progressing along-route with aligned heading; hard leave-route still responsive.
2. **Recovery ceiling:** one-shot `connectivityRestoredGrant` after offline exhaustion so reconnect cannot permanently strand; manual Tap-to-retry still resets.
3. **Map teardown guard (DRIVER-APP-P class):** `mapMountedRef` drops late `queryRenderedFeaturesInRect` after unmount (crash was **16s after Rating-to-Home**, not mid-trip).
4. **Roundabout copy + exit parse:** “Take Nth exit” when Mapbox exit / instruction text is authoritative; never fabricate; directional yellow/grey icon redesign per owner screenshots.
5. **Sentry symbolication:** still blocked — `SENTRY_AUTH_TOKEN` unset; matching dSYMs for `1.0.6(4)` not uploaded. Crash **NOT declared resolved**.

Navigation recovery workstream remains **OPEN** (genuine missing-route recurrence on this trip).

---

## 10. MK-261211-002 Controlled OTA Gate Status (2026-12-12 ~08:30 UTC)

### Recorded genuine production achievements (accepted)

| Metric | Value | Classification |
|---|---|---|
| Initial scheduled countdown | **45.000 s** | Exact (`offered_at`→`expires_at`) |
| Offer creation→delivery ACK | **852 ms** | Poll/receipt ACK — **not** visible presentation / actionable card |
| Arrive | **951 ms** | |
| Start Trip | **772 ms** | |
| Complete→Rate | **913 ms** | |
| Rating→Home | **151 ms** | |
| Apple Pay capture | **£32.55** | Fully captured |
| Driver net | **£27.67** | |
| Invoice | **INV-261212-001** | |
| Audible countdown physical verification | — | **Not claimed** without owner confirmation |

### CU065 Sophia Tagoe — Customer version / feature audit (read-only)

| Check | Result |
|---|---|
| Native / runtime | iOS **`1.0.9(35)` app_version** / runtime **`1.0.8(35)`** (trip telemetry + `customer_active_devices`) |
| Loaded OTA | **`01a2605b-7caa-700e-b0ed-9777d575f377`** → git **`86ae794`** |
| Includes Phase A FG live-location recovery | **YES** (ancestor of stationary/publish fixes on that OTA lineage) |
| Includes Admin alert-sound implementation | **YES** (`bde06895` / `4d1857b` ancestry in OTA) |
| Phase C background location continuation | **NO** — `VERIFIED_PHASE_C_*_NATIVE_BUILDS` allowlists **empty**; build 35 not Phase-C-capable |
| Public App Store Customer version | **`1.0.8`** (iTunes GB, released 2026-12-04) — same train as runtime `1.0.8(35)` store build |
| Last-week native submission | EAS iOS store build **1.0.8 (35)** finished 2026-12-04 (`8e41ffdc…`); ASC was Waiting for Review → now **Ready for Sale** as public `1.0.8` |
| Newer OTA since trip | **Not adopted** at investigation time (tip beyond `01a2605b` / B2-only `d4d776a` not on device) |
| `customer_live_locations` for trip | **n = 0** (no published coordinates) |
| Classification | **NOT `OUTDATED_CLIENT_CONFIRMED`** — latest store-native train + Phase A OTA present; live marker + sound sync remain **OPEN**; reverify after any further Customer update |

### Navigation / map hardening (Driver local, post-`048e020`)

- Soft off-route: **3500 ms** + **4 distinct GPS `sampleKey`s**; stationary soft drift ignored; hard leave-route still responsive.
- Soft-along-route ignore now uses **pre-commit `prevAlong`** (was incorrectly reading post-hit `matchedPose`).
- Reconnect grant remains **one-shot**; flap after consume stays `leg_ceiling_exhausted`; exhaustion clears `isRerouting` (no stuck Rerouting…).
- Bounded nav milestones now also **ingest** → `app_performance_events` via existing `ingest-telemetry` (deduped, no lat/lon; **no new Edge deploy**).
- Roundabout: structured exit preferred; text parse only when unambiguous; UK road numbers rejected; icon family board archived under Driver `docs/screenshots/nav-icons-mk261211/`.
- DRIVER-APP-P: `mapMountedRef` + **`mapNativeOpGenerationRef`** guards before native query **and** after async completion — still **defensive mitigation only**; crash **P0 OPEN**.
- Jest: **465** navigation/OTA-related tests PASS.

### Release gates — controlled Driver OTA

| Gate | Status |
|---|---|
| Nav / map / OTA lock regressions | **PASS** (local) |
| Icon redesign visual board | **PASS** (design board; **physical iOS/Android device screenshots still required**) |
| Paired iPhone 15 Pro Max stress (Rating→Home / map lifecycle) | **BLOCKED** — device paired/booted but **ONECAB Driver not installed** (only third-party taxi apps present) |
| `SENTRY_AUTH_TOKEN` + matching dSYM upload | **BLOCKED** — token unset; no matching `1.0.6(4)` dSYMs / Xcode archives recovered; permanent retention process still required |
| `OTA_CRITICAL=1` publication | **HELD** until physical iPhone stress + icon device screenshots clear |

Customer B2 remains **10%**. No Customer OTA / backend deploy / store submit in this gate.

---

## 11. Physical gate + CU065 deep audit (2026-12-12 ~08:45 UTC)

### Physical install blocker (paired iPhone 15 Pro Max)

- Device: **connected**, Developer Mode **Enabled**, UDID `00008130-00146C260C0A001C`.
- `com.onecab.driver.app`: **not installed** (only third-party taxi apps present).
- Mac codesign: **`0` valid identities** — cannot local-sign. Provisioning profiles for Driver exist.
- Owner steps: `onecab-driver-native/docs/PHYSICAL_DEVICE_INSTALL_AND_SENTRY.md`.
- EAS IPA for `1.0.6(4)` (`27b118d4…`): artifact URL **404** (expired). Local cached IPA is **`1.0.7(17)`** — wrong UUID for DRIVER-APP-P.
- Controlled Driver OTA: remains **HELD**.

### CU065 live location (MK-261211-002) — historical publish diagnostics

Trip `71922f82…`. Empty post-trip `customer_live_locations` is **not** treated as proof (privacy cleanup).

| Finding | Evidence |
|---|---|
| Customer publisher never `publish_attempted=true` | `driver_location_publish_diagnostics` origin=`customer_client` / source=`customer_live_publisher` |
| AppState during arm | **`background`** at exclusive activation (`CUSTOMER_LIVE_ARM_WAITING` / `waiting_for_proximity`) and at Arrive (`CUSTOMER_LIVE_WAITING_FOR_FOREGROUND` + `CUSTOMER_LIVE_OPEN_APP_PROMPT`, `force_at_pickup`) |
| Phase C BG continuation | **Not available** on `1.0.8(35)` (empty allowlists) |
| Driver marker | `no_live_location` at `en_route_pickup` (~3.27 mi) and `at_pickup`; phase-blocked on `offer` / `in_progress` |
| Classification | **Locked-phone / background FG-only publisher** — not outdated client; green marker OPEN pending FG verify after customer update |

### CU065 alert sounds — independent of live location

| Finding | Evidence |
|---|---|
| Device sync rows | All trip-event keys: `outcome=failed_retryable`, `failure_reason=admin_asset_unavailable`, `effective_source=fallback_or_unknown`, `installed_version=null` |
| Last sync | `2026-12-11 19:54:57Z` on OTA `01a2605b…` / runtime `1.0.8(35)` |
| Admin mappings | Active (MESSAGE / Arrived / Notification WAVs) |
| Root class | **Admin asset install failed → bundled/fallback sounds** despite OTA containing Admin sound code — **OPEN** (not OUTDATED_CLIENT_CONFIRMED) |

### Navigation telemetry ingest proof

- Canary POST to production `ingest-telemetry` → **`ingested:1`**.
- Persisted allowlisted keys: `stage_name`, `stage`, `kind`, `reason`, `trigger`, `attempt`, `route`, `generation`, `duration_ms`, `outcome`, …
- Non-allowlisted keys (`milestone`, `leg_id`, `detail`) **stripped** as designed.
- Driver client remapped to allowlisted aliases (schema v2). Dedicated key allowlist draft: `admin-new/docs/drafts/INGEST_TELEMETRY_NAV_MILESTONE_ALLOWLIST.md` (**not deployed**).

### Still OPEN

DRIVER-APP-P, DRIVER-APP-N, physical nav/icon screenshots, two-hour soak, 12–24h endurance, Sentry dSYM for `1.0.6(4)`, controlled Driver OTA, CU065 marker FG reverify, CU065 sound asset install.

---

## 12. Permanent Customer recovery continuation (2026-12-12 ~morning UTC)

### Live location — confirmed root cause (MK-261211-002)

Recorded as a **genuine production occurrence** of the **foreground-only Customer location publisher** limitation (Phase A installed; Phase C absent on binary).

**Not** `OUTDATED_CLIENT_CONFIRMED`.

| Submitted Customer iOS train | Value |
|---|---|
| Version / build | **1.0.8 (35)** |
| Git commit | **`27d5473c`** |
| Runtime | **1.0.8(35)** |
| EAS build | `8e41ffdc…` finished 2026-12-04 |
| ASC / public | **Ready for Sale** since **2026-12-04** (iTunes GB `1.0.8`) — **no** manual release pending |
| Phase C | **Missing** — `UIBackgroundModes` had no `location`; verified allowlists empty |
| Release plan | Customer `docs/PHASE_C_NATIVE_RELEASE_PLAN.md` — **no submit without approval** |

### Admin alert sounds — root cause + local repair

| Scope (14d) | Result |
|---|---|
| iOS | **5 devices** / **45** event rows — `failed_retryable` / `admin_asset_unavailable` / `fallback_or_unknown` / runtime **1.0.8(35)** |
| Android | **3 devices** / **22** rows — `SOUND_URI_REJECTED`; **1** device partial `synced_admin` (5) on **1.0.9(67)** |
| CU065 | `ios-5c46bbb4…` — 9 failed keys @ 2026-12-11 19:54Z (OTA `01a2605b…`) |
| Storage | Bucket `alert-sounds` **public**; objects present; sample WAVs **HTTP 200 RIFF** |

**Underlying reason (iOS `admin_asset_unavailable`):** client download/install path failed to materialise a validated local Admin WAV (generic reason collapsed all download/install failures). Server objects and public URLs are healthy — **not** missing Admin mappings / not outdated-client.

**Local Customer repair (pushed `807cea0`):**

- `alertSoundCache`: `downloadAsync` → **fetch+base64 write fallback**; concurrent coalescing; granular `reason` via `resolveCachedAlertSoundUriDetailed`
- `syncOs`: surfaces granular reasons; iOS Library install **base64 rewrite** if `copyAsync` fails; preserves prior Library version marker on failure
- Coordinator: **progressive recovery backoff** (30s → 2m → 5m) on reconnect
- Heads-up still uses bundled temporary fallback; OS sync never falsely stamps Admin installed
- Jest alert-sound suites: **73 PASS**
- **Customer OTA not published** — repair is local until separately approved

Android `SOUND_URI_REJECTED` remains a **native NotificationManager/FileProvider acceptance** class (post-download) — tracked separately; may need native follow-up after OTA proves iOS recovery.

### Physical Driver / Sentry (still blocked — independent)

- Codesign: still **0** identities — owner restore/create steps in Driver `docs/PHYSICAL_DEVICE_INSTALL_AND_SENTRY.md` (Keychain restore first; new Development cert only if absent; **no revoke**)
- Baseline App Store crash repro vs Candidate local `64ddb20+` — must not be conflated
- DRIVER-APP-P / DRIVER-APP-N remain **P0 OPEN** (see §13)

### Navigation telemetry allowlist draft

- Remapped aliases preserve meaning (canary PASS acknowledged): `milestone`→`stage_name`, `leg_id`→`route`, `map_surface_generation`→`generation`, latencies→`duration_ms`/`edge_rtt_ms`/`route_fetch_ms`
- Draft expanded: `admin-new/docs/drafts/INGEST_TELEMETRY_NAV_MILESTONE_ALLOWLIST.md` (keys, validation, limits, dedupe, volume, CPU, privacy, rollback)
- **Edge deploy NOT executed** — awaiting separate approval

### Gates preserved

Driver OTA **HELD**; Customer B2 **10%**; no store submit / Customer OTA / DB migration / Edge deploy in this tranche.

---

## 13. Device crash UUID + dSYM blockers (2026-12-12 ~09:00 UTC)

### Retrieved device crash (paired iPhone 15 Pro Max)

| Field | Value |
|---|---|
| File | `ONECABDRIVER-2026-12-12-072239.ips` (retained under Driver `tmp/sentry-dsym/ios-1.0.7-16/`) |
| Version / build | **1.0.7 (16)** App Store — **not** `1.0.6(4)` |
| Binary UUID | **`482DC033-6E83-3FCC-AA18-EE9A763D173C`** |
| Exception | `EXC_BAD_ACCESS` / `SIGSEGV` / `KERN_INVALID_ADDRESS` |
| Faulting thread | 18 — `objc_retain` → unsymbolicated `ONECABDRIVER` offsets (Mapbox/Metal loaded in process; stack not yet symbolicated) |
| App now installed? | **No** (only third-party taxi apps); crash log retained |

### Symbol artifact status

| Artifact | UUID / result |
|---|---|
| Need for this crash | `482DC033-…` |
| ASC 1.0.7(16) / 1.0.6(4) | `Includes Symbols=Yes` but **`dsymurl=null`** (no session download URL) |
| EAS IPA build `1c9194bd…` (plist 16) | UUID **`0CB0DF1E-…`** — **mismatch** |
| Cached `driver-ios-17.ipa` | UUID **`18095DBF-…`** — **mismatch** |
| EAS IPA `27b118d4…` (`1.0.6(4)`) | still **404** |
| `SENTRY_AUTH_TOKEN` | **unset** |
| ASC AuthKey on disk | `AuthKey_Q25MCMLNQB.p8` — **Issuer ID missing** |

**Do not upload** mismatched IPAs/dSYMs. Owner: set Sentry token; obtain dSYM whose `dwarfdump --uuid` equals **`482DC033…`** via Xcode Organizer Download Debug Symbols or ASC API with Issuer ID. **Do not loop unsupported ASC download attempts** while `dsymurl=null`.

Driver docs: `docs/PHYSICAL_DEVICE_INSTALL_AND_SENTRY.md`, `docs/SENTRY_NATIVE_SYMBOL_RETENTION.md`, `docs/NATIVE_RELEASE_ARTIFACT_TRACEABILITY.md`.

---

## 14. Native crash identity reconciliation (2026-12-12 ~09:10 UTC)

### Same trip window — identity conflict

| Source | Native identity | Time |
|---|---|---|
| Sentry DRIVER-APP-P + `driver_active_devices` (MK0007) | app **1.0.6** / runtime **`1.0.6(4)`** / OTA `01a266fd…` | still last_seen after crash |
| Perf `driver_complete_to_rate` | runtime **`1.0.6(4)`** / OTA `01a266fd…` | 07:22:18Z |
| Perf Rating→Home | (runtime null in row) | 07:22:22Z |
| Physical `.ips` (paired iPhone) | App Store **1.0.7(16)** UUID **`482DC033…`** / `EXC_BAD_ACCESS` @ `0x49fb186f2a8` / thread 18 `utility-qos` | capture **07:22:38.590Z** (~16s after Rating→Home) |

**Verdict:** same **teardown window** as DRIVER-APP-P (≈16s after Rating→Home on trip `71922f82…`). **Not** proven same binary: MK0007 telemetry still asserts Expo runtime **`1.0.6(4)`**, while IPS CFBundle is **`1.0.7(16)`**. Without Sentry `debug_meta` image UUID, treat as **same incident class / same window**, dual identity evidence — do not discard either record.

### Why Sentry can report the wrong native release

Driver (and Customer) `Sentry.init` previously set `release`/`dist` from **`Constants.expoConfig`** (OTA-overwritable). Device bind `app_version` used the same. That can tag crashes with JS/OTA marketing identity instead of Info.plist.

**Local repair (this tranche):** `nativeAppIdentity.ts` — Sentry release/dist + Driver bind `resolveAppVersion` + Customer version label prefer `Application.nativeApplicationVersion` / `nativeBuildVersion`; tag `native_version` / `native_build` vs `expo_config_*`.

### EAS build 16 ≠ App Store UUID

EAS `1c9194bd…` labeled build **16** but runtime **1.0.7(17)**; IPA UUID **`0CB0DF1E…`** ≠ App Store crash UUID. Retention process: `docs/NATIVE_RELEASE_ARTIFACT_TRACEABILITY.md`.

### DRIVER-APP-P stack (unsymbolicated)

Faulting thread 18 (`com.apple.root.utility-qos`): `objc_retain` → `ONECABDRIVER` offsets → GCD. Mapbox/Metal loaded in-process but **not** on the faulting frames. Consistent with native lifetime/UAF after async work; **does not alone prove Mapbox**. Keep map teardown guards; **P0 OPEN**.

### Gates

Driver OTA **HELD**; Customer B2 **10%**; no store submit / OTA / Edge / migration without approval.

---

## 15. Controlled Customer iOS sound OTA + Android native prep (2026-12-12 ~09:22 UTC)

### Customer iOS sound OTA — PUBLISHED (adoption / audible proof OPEN)

| Field | Value |
|---|---|
| Commit | **`40e3e20`** (includes `807cea0` sound repair + `49211ae` native identity) |
| Platforms | **iOS only** (`OTA_PLATFORMS=ios`) — Android **not** published |
| B2 | **10%** preserved; Health V2 OFF |
| Primary runtime `1.0.8(35)` update ID | **`01a2698c-63c9-71d9-8153-13a1be79d7ae`** (group `5db66d26…`) |
| Also published | `1.0.7(33)` → `01a2698d-1ca3…`; `1.0.7(32)` → `01a2698d-cfab…`; `1.0.6(31)` → `01a2698e-861d…`; `1.0.6(24)` → `01a2698f-31d7…` |
| Archives | Customer `.ota-artifacts/20261212T091731Z-40e3e20/` (+ matching `.hbc` / `.map`) |
| Sentry map upload | **pending_auth_token** |
| Rollback | Customer `docs/CUSTOMER_IOS_SOUND_OTA_2026-12-12.md` |
| Device adoption / CU065 audible | **NOT YET EVIDENCED** (cold-start adoption pending; service-role census unavailable at publish) |

Sound workstream remains **OPEN** until genuine device proof of Admin WAV download + native install + audible OS notification. Publication ≠ production verification.

### Android `SOUND_URI_REJECTED` — local native repair (no OTA / no submit)

| Field | Value |
|---|---|
| Evidence | 3 devices / 22 `SOUND_URI_REJECTED`; 1 partial sync |
| Local repair | `OneCabAlertSoundChannelModule` filesDir → **externalFilesDir** FileProvider retry + OEM grants; `onecab_alert_sound_paths.xml` `external-files-path` |
| Plan | Customer `docs/ANDROID_ADMIN_SOUND_URI_REJECTED_PLAN.md` — proposed Android **1.0.9 (68)** when store submit approved |
| Ship path | **Native binary required** (Kotlin/XML); not OTA-safe alone |

### Phase C native release prep (no submit)

| Field | Value |
|---|---|
| Plan | Customer `docs/PHASE_C_NATIVE_RELEASE_PLAN.md` |
| Proposed iOS | **1.0.9 (36)** / runtime `1.0.9(36)` |
| Proposed Android | **1.0.9 (68)** / runtime `1.0.9(68)` (may co-ship Android sound FileProvider fix) |
| Tip at prep | Customer **`40e3e20`** (Phase C already on master — do not duplicate) |
| Permissions | When-In-Use + iOS `UIBackgroundModes.location` + Android FGS location; **`ACCESS_BACKGROUND_LOCATION` blocked**; no Always |
| Signed candidates | **BLOCKED** — Mac still **0** codesigning identities |
| `VERIFIED_PHASE_C_*` | Remain **empty** until physical PASS + owner unlock |

### Identity reconciliation (continued)

Native-first Sentry / bind identity on Customer **`49211ae`** / Driver **`44beaf3`**. Dual evidence Sentry `1.0.6(4)` vs IPS `1.0.7(16)` for DRIVER-APP-P window **unchanged** — same incident class, not same-binary-proven. Required dSYM UUID still **`482DC033-…`**.

### DRIVER-APP-P / N + nav telemetry

- Both crash streams remain **P0 OPEN**; Driver OTA **HELD**.
- Nav allowlist draft verified (limits / dedupe / privacy / CPU / rollback) — Edge **not** deployed; production remapped canary preserved.
- Owner blockers: Apple Development codesign restore, ASC Issuer ID, `SENTRY_AUTH_TOKEN` (no revoke).

### Gates preserved

Driver OTA **HELD**; Customer B2 **10%**; no Android sound OTA; no native store submit; no Edge / DB / B2 expansion / financial or dispatch policy changes.

---

## 16. Native identity SSOT expansion + DRIVER-APP-P heartbeat hypothesis (2026-12-12 ~09:50 UTC)

### Native identity — permanent cross-platform standard

Driver + Customer now share authoritative helpers in `nativeAppIdentity.ts`:

- `resolveAuthoritativeAppVersion` / `BuildNumber` / `VersionLabel`
- `resolveSeparatedClientIdentity` (native ≠ expoConfig ≠ runtime ≠ loaded OTA)
- `resolveTelemetryAppIdentityFields` for perf / sound / cold-start / bind

Consumers migrated: Sentry release/dist + tags (`native_*`, `expo_runtime_version`,
`loaded_update_id`), Admin device bind, lifecycle/offer/rating/cancel/go-online/
earnings/wallet/scheduled telemetry, OTA diagnostics, alert-sound sync, sidebar /
support diagnostics. Lock: `nativeAppIdentityAuthority.lock.test.ts`.

**Sentry sourcemap association:** OTA archives continue to key
`onecab-customer@<version>` / dist `<build>` from the **runtime train**
(`1.0.8(35)` → release `1.0.8` dist `35`), matching native Info.plist on those
binaries. Native-first release/dist does **not** break map association for
store trains where marketing version equals runtime major.minor.patch.

Do **not** retrospectively rewrite historical diagnostic rows.

### Customer iOS sound OTA status

| Item | Status |
|---|---|
| Repair `807cea0` | In published OTA tip lineage |
| Identity `49211ae` | OTA-compatible; included in **`40e3e20`** iOS-only publish |
| Primary update `1.0.8(35)` | **`01a2698c-63c9-71d9-8153-13a1be79d7ae`** |
| Follow-up identity SSOT OTA | **Published** tip **`7ab7462`** — primary `1.0.8(35)` → **`01a269ac-4f80-7934-b818-6e266544035c`** |
| Device adoption / audible | **OPEN** — not production-verified |

### DRIVER-APP-P — broadened investigation

Doc: Driver `docs/DRIVER_APP_P_NATIVE_TEARDOWN_INVESTIGATION.md`.

- **Not** confirmed Mapbox (Mapbox/Metal absent from faulting frames).
- Strong register evidence for `OneCabNativeHeartbeat` `CLLocation`+`Date` on
  `utility-qos` without synchronisation → minimal `NSLock` local repair
  (native binary required; OTA cannot ship).
- Symbol confirmation still requires dSYM UUID **`482DC033-…`** (owner).
- Map teardown guards retained. DRIVER-APP-N independent / OPEN.

### Gates

Driver OTA **HELD**; Customer B2 **10%**; no Android sound OTA; no store submit;
no Edge/DB/B2 expansion.

---

## 17. Customer review freeze + Driver P0 execution (2026-12-12 ~14:10 UTC)

### Customer store review (console — not physical proof)

| Platform | Candidate | Review status | Release method |
|---|---|---|---|
| Apple | iOS **1.0.9 (36)** | **Waiting for Review** (submitted today 13:32) | **Automatically release this version** after approval; phased release **off** (all users immediately); keep existing rating |
| Google | Android **1.0.9 (68)** | **Available on Google Play** — full rollout (published **2026-12-12 14:04**) | Managed publishing was **OFF** → auto-published after approval |

Customer RC **frozen** through remaining Apple review: no unnecessary Customer code / OTA / native rebuild / SDK upgrade.
`VERIFIED_PHASE_C_*` remain **empty**. B2 **10%**. Store publish ≠ functional / Phase C / sound verification.

### DRIVER-APP-P — concurrency audit completed (native still unshipped)

- Prior `NSLock` / `withState` on `latestFix` + tick claim: acknowledged on master.
- Follow-up lifecycle harden: stop clears fix under lock; utility block aborts after stop before sample/ping;
  `running` gated through `withState`. Lock tests expanded.
- Still **P0 OPEN** until dSYM `482DC033…` symbolicates the IPS and a candidate native build soaks.

### DRIVER-APP-N — Sentry stack retrieved (same App Store UUID; different cause)

| Field | Result |
|---|---|
| Event | `dadddda6a5ba4930b87d6550c072ca24` |
| Native | App Store **1.0.7(16)** `app_id` **`482DC033…`** (OTA tags still wrongly said 1.0.6(4)) |
| Stack | Main thread: `CALayer setFrame` → MapboxCoreMaps → MapboxCommon `condition_variable` wait |
| Breadcrumb | `driver_map.surface_recovery` `style_stall` @ 08:00:25Z; hang @ 08:00:27Z; `DidFinishRenderingMapFully is not supported` |
| Mitigation | Cold-start generation-0 style stall **15 s** (was 8 s remount); doc `docs/DRIVER_APP_N_STARTUP_HANG_INVESTIGATION.md` |
| Verdict | Independent of heartbeat UAF; **P0 OPEN** pending physical cold-start Instruments |

### Navigation

Code+locks for false-reroute / blue geometry recovery / stale response / roundabout / gold icons /
map teardown guards remain **CODE_READY**. Physical nav matrix + icon device screenshots still **OPEN**.
Driver OTA **HELD**.

### Consolidated Driver native RC (prep only — no store submit)

| Field | Value |
|---|---|
| Live App Store | **1.0.7 (16)** |
| Checked-in defaults | iOS **1.0.7 (17)** / Android **67** |
| Next consolidated candidate (after native regen) | Prefer **1.0.8 (18)** / Android **68+** once heartbeat + map cold-start + identity land in one binary |
| Includes when cut | Heartbeat lock+lifecycle, map cold-start stall, nav recovery lineage, native identity SSOT |
| Gates | Physical regression + artifact UUID traceability; OTA HELD; **no store submit without separate approval** |

### dSYM

Sentry project has **0** debug files for `482DC033…`. ASC Issuer ID still missing for API download.
Token present locally for event read only. Do not upload mismatched IPAs.

### Gates preserved

Driver OTA **HELD**; Customer B2 **10%**; no Edge/DB/B2 expansion; no financial/dispatch policy change;
iOS 27 / Xcode 27 work stays **isolated** from these RCs.

---

## 18. Driver consolidated RC prep + APP-P/N hardening (2026-12-12 ~14:35 UTC)

### Customer Android 68 — published; adoption started (read-only)

| Field | Result |
|---|---|
| Play | **1.0.9(68)** Available / full rollout |
| First `customer_active_devices` row | **android `1.0.9(68)`** last_seen **2026-12-12T14:23:04Z** |
| Apple | **1.0.9(36)** still Waiting for Review · auto-release |
| Freeze | Customer code/OTA/SDK freeze held · B2 **10%** · Phase C allowlists **empty** |
| Functional verify | **OPEN** (sounds / Phase C / booking — not claimed from publish) |

### DRIVER-APP-P

- Added **`sessionGeneration`**: bumped on start and stop; utility workers abort when generation mismatches (rapid stop→start cannot resume stale HTTP).
- Prior NSLock + stop-clear-fix + active-session guards retained.
- Lock tests updated. Still **P0 OPEN**.

### DRIVER-APP-N

- Confirmed iOS `@rnmapbox/maps` 10.x: **`DidFinishRenderingMapFully` unsupported**; wired **`onDidFinishRenderingFrameFully`** + **`onDidFinishLoadingMap`**.
- Progress-aware remount deferral (`shouldDeferStyleStallRemount`, max 2 defers) so the 15s cold-start stall is not the only lever.
- Still **P0 OPEN** — needs physical cold-start p50/p95/p99 (devices offline this tranche).

### Consolidated Driver native RC

| Field | Value |
|---|---|
| Versions | iOS **1.0.8(18)** · Android **1.0.8(68)** (Play Driver live was 66; 68 free) |
| iOS EAS | `313495ac-14d0-438e-9174-d3508e2aa19f` (queued; **no submit**) |
| Android EAS | `6601d6fd-8122-4d4b-9161-1c8476f49933` (queued; **no submit**) |
| Doc | Driver `docs/release-candidates/DRIVER_1.0.8_18_68_CANDIDATE.md` |
| Store submit | **NOT approved** |

### Physical / performance / symbols

- Nav matrix + icon screenshots: **not run** (iPhones offline; no Android adb).
- **Driver production telemetry** (last 1000 `driver_app` rows, read-only 2026-12-12):

| Metric | n | p50 | p95 | p99 | Notes |
|---|---:|---:|---:|---:|---|
| `driver_accept_ride` | 25 | 1806 | 2333 | 3476 | **Above 1 s target** (17 PERF_WARNING / 8 OK) |
| `driver_accept_tap_to_server_ack` | 25 | 1617 | 2248 | 2972 | Technical ack path |
| `driver_offer_receive_to_card` | 54 | 316 | 1092 | 35193 | p50 under 1 s; p99 outlier/timeouts |
| `driver_arrive_pickup` | 27 | 1308 | 2913 | 4646 | |
| `driver_start_trip` | 25 | 766 | 9801 | 11897 | p50 OK; heavy tail |
| `driver_complete_to_rate_passenger` | 25 | 1317 | 3490 | 8239 | |
| `driver_rating_to_home` | 22 | 216 | 312 | 360 | Consistently sub-second |
| `driver_scheduled_accept` | 15 | 1217 | 2209 | 2242 | Slightly over 1 s p50 |
| `driver_cold_start_to_home` | 405 | 756 | 2516 | 15260 | Heavy p99 tail |
| `driver_go_online` | 198 | 185 | 2002 | 7218 | |

- Customer Android **68** cold-start sample (n=4, same day): p50 **1056** / p95 **1233** / p99 **1251** ms — identity `runtime_version=1.0.9(68)` present; **not** sound/Phase C proof.
- dSYM `482DC033…`: Sentry still 0 matching files; ASC Issuer ID still owner-gated.

### Gates

Driver OTA **HELD** (superseded by §19 nav OTA publication); Customer B2 **10%**; no Edge/DB/B2 expansion; iOS 27 isolated.

---

## 19. Driver navigation OTA published + RC FINISHED (2026-12-12 ~15:35 UTC)

### Driver navigation OTA — **PUBLISHED** (HOLD lifted for this tranche only)

| Field | Result |
|---|---|
| Message | **MK-261211-004** false-reroute / blue-route recovery / stuck Rerouting / roundabout / gold icons / FrameFully lifecycle |
| Publish SHA | `e3072bf1ab2bdcfb12cbd8087e6dec05ce017cca` |
| Branch | `ota/production-compat-2026-12-12-nav-lifecycle` (not master — master is RN **0.86.3**) |
| Compat | RN **0.86.0** / Expo **~57.0.7** / Hermes **250829098.0.14** — `OTA_COMPAT_PASS` |
| Excluded | Native heartbeat NSLock / `sessionGeneration` (DRIVER-APP-P) |
| Activation | Cold-start only — **no** forced reload / **no** active-trip interrupt |
| Physical | **OPEN** (devices offline ≠ publish blocker for this approved OTA) |

| Runtime | Platform | Group ID | Update ID |
|---|---|---|---|
| 1.0.7(17) | ios | `cb0232fa-7013-48e7-8f3e-b31289c922d0` | `01a26ae0-b96c-7458-abb4-0218a721a792` |
| 1.0.7(67) | android | `ddec4e72-9b0c-47c1-a472-0f1c86412da3` | `01a26ae1-cf38-7d34-b912-17e95e9509cd` |
| 1.0.7(16) | ios | `998a4637-356a-48d6-86ce-180626f4cbbf` | `01a26ae2-7f83-796d-bd8e-b6d16c610832` |
| 1.0.7(66) | android | `90fd272a-8a48-4d18-b3a2-8c1f6e492949` | `01a26ae3-123d-79f7-aeee-f36f5cdc63aa` |
| 1.0.6(4) | ios | `0d1efe44-d383-4af5-9fd0-9d9ae75e3038` | `01a26ae3-a530-7913-8f95-1678631f9486` |
| 1.0.6(64) | android | `34af428b-36fc-4684-847e-13f22626a5e2` | `01a26ae4-30a1-7e6b-9704-1d56e28d1969` |

Rollback groups (prior MK-261211-003): iOS 17 `52e475c4…` · Android 67 `2a98979c…` · iOS 16 `4fa2eff0…` · Android 66 `f284b6f0…` · iOS 4 `a4c03a31…` · Android 64 `7fa3ca68…`.

Regression: nav/map/OTA locks **114/114 PASS**; `tsc --noEmit` **PASS**; live manifests asserted for all six runtimes.

### Consolidated native RC — both **FINISHED** (no store submit)

| Platform | Build | Status | Artifact |
|---|---|---|---|
| iOS 1.0.8(18) | `313495ac-14d0-438e-9174-d3508e2aa19f` | **FINISHED** | IPA `idSvetqw2npfYWChFGcekGM_NGOAmc78qhLeI5v8ZfA.ipa` |
| Android 1.0.8(68) | `6601d6fd-8122-4d4b-9161-1c8476f49933` | **FINISHED** | AAB `YPoZnefkDL3LZ8AnxpPzEjNSKJWIYxUW25aBT5B3a0c.aab` |

Git SHA `151f1ac977…`. Local archive: Driver `docs/release-candidates/artifacts-1.0.8-18-68/`. **No store submission.**

### Performance (14d prod re-query 2026-12-12; no claimed improvement from today’s OTA yet)

| Metric | n | p50 | p95 | p99 | Cause notes |
|---|---:|---:|---:|---:|---|
| `driver_accept_ride` | 26 | **1821** | 2387 | 3479 | Dominated by **Edge RTT** p50 **1625 ms**; pre-edge **35 ms**; UI tap→busy / state→interactive ≈ **0** |
| `driver_scheduled_accept` | 15 | **1217** | 2209 | 2242 | Edge accept RPC path (client UI not the bulk) |
| `driver_arrive_pickup` | 27 | **1308** | 2913 | 4646 | Edge TTFB often 2–5 s on slow rows |
| `driver_complete_to_rate_passenger` | 25 | **1317** | 3490 | 8239 | Slow rows show elevated `edge_ttfb_ms` (2–9 s); settlement often sub-second |
| `driver_offer_receive_to_card` | 56 | **316** | 1005 | **35007** | Healthy success n=53 p50 **308**; p99 = **2 PERF_TIMEOUT** outliers (40.1 s `fetch_miss`, 30.8 s) |
| `driver_start_trip` | 25 | **766** | 9801 | **11897** | Worst row `edge_ttfb_ms=10945` with `edge_server_ms=756` → **mobile transport stall**, not server CPU |
| `driver_cold_start_to_home` | 406 | **755** | 2516 | **15215** | Healthy cold `authenticated_active` p50 **766**; p99 includes error/recovery paths; max **1.7e6 ms** is a clock/session anomaly (retain, do not drop) |
| `driver_rating_to_home` | 22 | **216** | 313 | 360 | Consistently sub-second |

**Decline / cancel-sheet telemetry:** client instrumentation exists (`driver_decline_offer`, `driver_cancel_sheet_ui`, `driver_cancel_to_home`) but **0 rows** in 30d prod. Cancel-sheet emitter posts with **anon-only** fetch (likely auth drop); decline emit path is wired but no stored samples — treat as **telemetry gap OPEN** (not proof that declines never happen).

No actual p50 improvement claimed from MK-261211-004 yet (nav OTA; activation pending cold starts).

### Still P0 OPEN

- **DRIVER-APP-P** (native heartbeat) — requires native RC install; excluded from OTA
- **DRIVER-APP-N** — FrameFully JS shipped via OTA; native hang verification still **PHYSICAL_OPEN**
- Nav physical matrix **OPEN**
- Accept / Arrive / Scheduled Accept / Complete-to-Rate still above 1 s technical p50 (Edge/network dominated)
- Customer freeze · B2 **10%** · Phase C allowlists **empty** · no Edge/DB · no store submit

---

## 20. Nav OTA adoption + RC completeness + Accept/telemetry audit (2026-12-12 ~15:45 UTC)

### Navigation OTA adoption (MK-261211-004)

| Field | Result |
|---|---|
| First adopter | **Ahmed Osman Wehliye** · iOS · runtime `1.0.6(4)` · loaded `01a26ae3-a530-7913-8f95-1678631f9486` · registered **15:40:50Z** |
| Other active drivers | Still on prior OTAs (`01a266fd…` / `01a266fb…`) — cold-start activation pending |
| MK0007 | No driver row matched by name/email/internal profile code in this query window |
| Nav milestone rows since publish | **0** (no post-OTA active-trip nav ingest yet) |
| Physical verification | **OPEN** — no forced reload |
| Rollback | Prior MK-261211-003 groups retained (see §19) |

Functional nav outcomes (reroute / blue route / icons / roundabouts) remain **unverified in production** until adopters complete live trips + feedback.

### Native RC completeness — **do not submit**

| SHA | Role |
|---|---|
| `151f1ac977` | EAS RC build tip (iOS 18 / Android 68 FINISHED) |
| `0ba00339` | Master tip with full APP-P/N native+JS |
| `e3072bf1` | Published nav OTA (JS-only; no native heartbeat) |

**Diff `151f1ac` → `0ba00339` is not docs-only.** Missing on both FINISHED candidates:

1. **`sessionGeneration`** heartbeat stale-worker gate (DRIVER-APP-P) — RC has `NSLock` only  
2. **FrameFully / LoadingMap / remount deferral** (DRIVER-APP-N) — RC still wires unsupported `MapFully`

Installable Android APK archived: `driver-1.0.8-68-universal.apk` (bundletool universal, **debug-signed** sideload QA). No store submit. No automatic rebuild this tranche — rebuild from `0ba00339+` required before any submission approval.

Heartbeat defect is **not fixed** in current production store binaries or these RC candidates.

### Accept latency — correlated request decomposition (n=14 with Edge breakdown, 14d)

Do **not** subtract independent percentiles across different cohorts; figures below are **p50 within the same correlated rows**:

| Segment | p50 (ms) | Notes |
|---|---:|---|
| Client pre-Edge | **30** | getSession/auth context ~10 |
| Client TTFB / Edge RTT | **1648 / 1698** | Dominates wall time |
| Edge execution (`edge_total_ms`) | **646** | Auth ~158 · validation ~74 · lock ~61 · pre-RPC parallel ~119 · accept RPC/assign ~208 |
| Transport gap (`edge_rtt − edge_total`) | **1115** | Mobile network / TLS / connection — largest residual |
| Response → state / UI interactive | **2 / 0** | Not the bottleneck |

Evidence-backed opportunities (no speculative Edge deploy this tranche):

1. Reduce **transport gap** via connection reuse / warm Edge path measurement on device  
2. Review **Edge auth (~158 ms)** and eligibility/docs lookup (~74 ms) for safe caching — financial/dispatch SSOT must hold  
3. Client Accept path already ~30 ms — further client micro-opts will not hit sub-second alone  

Sub-second Accept requires cutting transport + Edge execution together; single-trip proof (806 ms on 2026-12-11) shows it is achievable when Edge RTT ~775 and `edge_total` ~489.

### Offer-to-card PERF_TIMEOUT outliers (retained)

| When | ms | Outcome | Flow | Runtime |
|---|---:|---|---|---|
| 2026-12-01 | **40126** | `fetch_miss` | `notification_tap` | Android `1.0.6(64)` |
| 2026-11-29 | **30818** | `success` | `notification_tap` | Android `1.0.6(64)` |

Both exceed the 10 s `timeout_budget_ms` label while spanning notification-tap → card. Consistent with **background / wake / hydration recovery** (not pure foreground Realtime). Kept in p99. Start Trip / Complete-to-Rate tails remain **elevated `edge_ttfb_ms`** transport stalls.

Cold-start max **1.7e6 ms** remains classified as **measurement anomaly**; p99 ~15 s includes real error/recovery paths.

### Decline / cancel-sheet telemetry — rejection mechanism confirmed

| Check | Result |
|---|---|
| `ingest-telemetry` `verify_jwt` | **false** |
| Anon Bearer probe (`driver_cancel_sheet_ui`) | **HTTP 200 ingested:1** — then deleted |
| Suspected anon-only auth block | **DISPROVEN** |
| Driver declines (30d `ride_offers`) | **3** (all 2026-11-20…26) · **0** telemetry rows |
| Driver cancels (30d `trips`) | **0** (`cancelled_by` = system/admin/rider only) |
| Client instrumentation | Present on OTA tip for decline + cancel sheet + cancel→home |

**Gap interpretation:** cancel-sheet zero rows match **zero driver-initiated cancels**. Decline zero rows despite 3 Nov declines remains an **emit-path / historical instrumentation** defect to repair on next approved client ship (ensure `completeOfferDeclinePerf` always fires; add sheet-dismiss `abandon` emit). **No Edge deploy** prepared without approval.

### Still P0 OPEN / boundaries

DRIVER-APP-P/N **OPEN** · nav physical **OPEN** · Accept p50 still Edge/transport-bound · Customer freeze · B2 **10%** · Phase C empty · no Edge/DB · no store submit.

---

## 21. Replacement native RC 19/69 + nav trip evidence (2026-12-13)

### Navigation OTA (MK-261211-004) — continued monitoring

| Field | Result |
|---|---|
| MK0007 resolved | Driver UUID `56136f5f-1a3a-4a14-bb23-439b3951415a` = **Ahmed Osman Wehliye** via `driver_active_devices` (not name/email) |
| MK0007 device | iOS · runtime `1.0.6(4)` · loaded `01a26ae3-a530-7913-8f95-1678631f9486` · online |
| Second adopter | Android · runtime `1.0.7(67)` · loaded `01a26ae1-cf38-7d34-b912-17e95e9509cd` · driver `c40dd8a6…` (AHMED OSMAN WEHLIYE) |
| Other four runtimes | Still **0** devices on MK-261211-004 (cold-start pending) |
| Nav milestones since publish | **101** rows (`driver_active_trip_navigation`) — **not** instrumentation/ingestion failure |
| Correlated trip | `049fd0a5-cb59-4d74-9fe5-71c915d9c6f8` · MK0007 · completed · stages include `off_route` success + `route_recovery_initiated` / `route_recovery_completed` |
| Physical verification | Remains **OPEN** for user-visible blue route / icons / roundabouts confirmation (telemetry proves session + recovery path; not a full repair PASS) |
| Additional OTA | **None** (no approval) |

Zero milestones at §20 (~15:45Z) was **absence of an active navigation session** before this trip — distinguish from emit/ingest failure.

### Replacement native candidates — FINISHED (no store submit)

| Platform | Build | Status |
|---|---|---|
| iOS 1.0.8(19) | `1d1254bc…` · tip `6f74c921` · UUID `BA76174A-15F5-32DD-8B80-7E008CB393DA` | FINISHED · TestFlight submit `aa327521…` ASC processing |
| Android 1.0.8(69) APK | `b79c1600…` · production keystore SHA-256 `62bb406f…` · 280801102 B | FINISHED · upgrade-compatible sideload |
| Android 1.0.8(69) AAB | `4ff66de4…` · fingerprint `905e548c…` · 163275377 B | FINISHED · archive only |

Tip completeness verified: `sessionGeneration` + `NSLock` + FrameFully/LoadingMap + nav + identity SSOT + action recovery + telemetry repairs. Prior 68 universal APK remains **debug-signed** — not production-upgrade compatible. DRIVER-APP-P/N still **P0 OPEN** until physical endurance on 19/69.

Archive: `onecab-driver-native/docs/release-candidates/artifacts-1.0.8-19-69/IDENTITY.md` (+ local IPA/APK/AAB gitignored).

### Accept optimisation

Proposals retained in `docs/performance/ACCEPT_LATENCY_OPTIMISATION_PROPOSALS_2026-12-12.md` (transport gap ~1115 ms + Edge ~646 ms). **No Edge deploy**.

### Offer presentation tail latency

Both historical PERF_TIMEOUT outliers retained (Android `1.0.6(64)` / `notification_tap`). Live OTA tip `e3072bf1` contains `presentOfferFromPushLifecycle`, ghost Realtime repair, bounded exclusive recovery, `fetch_miss` handling. Post-publish offer-to-card rows on new OTAs: success &lt;1 s (incl. `notification_tap`).

### Decline / cancel-sheet

Anon ingest DISPROVEN (unchanged). Client repairs for decline always-emit + cancel-sheet open/dismiss are on tip `6f74c921` (shipped in 19/69 binary; production OTA not republished). Continue monitoring for new decline/cancel-sheet rows after device adoption of 19/69 or future approved OTA. **No Edge deploy**.

### Boundaries (unchanged)

Customer freeze · B2 **10%** · Phase C empty · no unapproved backend/DB · no public native store submit · no additional production OTA · DRIVER-APP-P/N **OPEN**.

---

## 22. Genuine trip MK-261212-001 + nav icon discrepancy (2026-12-13)

**Trip** `MK-261212-001` / `049fd0a5…` · completed 2026-12-12 · Driver MK0007 iOS `1.0.6(4)` OTA `01a26ae3-a530…` (= published tip `e3072bf1`) · Customer Android `1.0.9(68)` OTA `ad5f101f…` embedded.

### Physical evidence

| Evidence | Verdict |
|---|---|
| Customer FG location-sharing UI (owner) | **PASS** — do **not** unlock Phase C |
| Driver blue route (3 screenshots + telemetry) | **PASS** sampled moments |
| Approved curved turn icons | **FAIL** — flat horizontal yellow arrows on Turn left/right |
| Icon redesign physically verified | **NO** |

### Icon root cause

OTA included `ActiveTripManoeuvreIcon`, but `ARROW_LEFT`/`ARROW_RIGHT` were flat chevrons — not owner-board curved L-stems. Repair prepared on Driver master + lock test; **OTA hold** pending approval. Comparison: `MK261212_001_NAV_ICON_COMPARISON.svg`. Full audit: Driver `docs/release-candidates/MK261212_001_TRIP_AUDIT.md`.

### Headline measured latencies (ms)

| Step | ms | Sub-s? |
|---|---:|:---:|
| Driver Accept total / Edge exec | **861** / **402** | yes / yes |
| Offer→card (accept wave) | **921** | yes |
| Start Trip | **687** | yes |
| Arrive | **1071** | no |
| Complete→Rate / Rating→Home | **1139** / **194** | no / yes |
| Preauth Edge / trip-create Edge | **3312** / **1168** | no / no |
| Customer loc publish / Driver marker | — | observability gap |

Finance: fare **£6.38** · commission **14%/89p** · driver net **549p** · captured · wallet net exactly-once · invoice `INV-261212-002`.

Nav reliability: Start recovery ~100 ms; **3** late `off_route` success clusters; continuous `route_source_applied` ≠ uninterrupted visual proof.

Boundaries unchanged: Customer freeze · B2 **10%** · Phase C empty · APP-P/N **OPEN** · no unapproved OTA/Edge/DB/store.

---

## 23. Nav icon OTA prep MK-261212-002 (2026-12-13) — NOT PUBLISHED

Master `6e193cd6` / `1bc81885` contains all three icon corrections (curved L-stems, roundabout tip+arrowhead, continue/slight mapping). Production-compat tip `d2780983` on `ota/production-compat-2026-12-13-nav-icons` (baseline `e3072bf1`, RN 0.86.0) — **OTA_COMPAT_PASS**. Native 1.0.8(19)/(69) built from `6f74c921` **lack** these JS fixes; deliver via OTA (no rebuild). Visual board + `manoeuvreIconShapeLock` added. Icon redesign still **not** physically verified. **No publish** until separate approval. Fare negotiation remains separate.

*End of programme charter + register (updated 2026-12-13 §23).*
