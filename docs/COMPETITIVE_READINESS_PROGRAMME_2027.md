# ONECAB Competitive Readiness Programme 2027

**Market focus:** Milton Keynes first, then expansion.  
**Target competitive readiness:** **1 February 2027**  
**Benchmarks:** Uber + Bolt (public documentation + legitimate physical-device testing only)  
**SSOT register:** this document  
**Last updated:** 2026-12-09 (15:15 UTC)

Pointers:

- Customer live-location architecture: `onecab-customer-native/docs/MK-261208-004_UBER_LEVEL_CUSTOMER_LIVE_LOCATION_ARCHITECTURE.md`
- Driver pointer: `onecab-driver-native/docs/MK-261208-004_CUSTOMER_LIVE_LOCATION_ARCHITECTURE_POINTER.md`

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
| C-LOC-01 | Live pickup share unreliable when app backgrounded / locked (MK-261208-001/004) | P0 | Phase A FG recovery OTA published; **MK-261209-001 = `FOREGROUND_PRODUCTION_VERIFIED`** (4.447 s publish→visible baseline); P0 Critical OTAs (`OTA_CRITICAL=1`) live (`cb4be33` / `894aec2`); **2026-12-09 16:33Z audit:** Driver `894aec2` **actively loaded on 2 devices** (1 Android `1.0.7(67)`, 1 iOS `1.0.6(4)`), Customer `cb4be33` **0 loaded yet** (last Customer activity 14:24Z), **0 post-OTA production trips**; local hardening committed: Driver stale-channel `CLOSED` guard + exponential rebind backoff (`8→16→32→60 s`) + no error-retry loop + independent privacy-safe latency metrics; Customer Phase C native binary build-floor gate (`iOS >= 36`, `Android >= 68`) failing closed on all 12 existing store binaries | A: **FOREGROUND_PRODUCTION_VERIFIED**; Driver `894aec2` adopted on 2 devices; Customer `cb4be33` published (0 loaded); local capability & recovery hardening committed | 4.447 s MK-261209-001 baseline; post-OTA trip & locked-phone Phase C remain **PHYSICAL_OPEN** |
| C-LOC-02 | No Uber-like pause/settings control for “share with driver” | P1 | In-trip + Privacy & Security controls | CODE committed (Phase B) | PHYSICAL_OPEN |
| C-LOC-03 | No proximity/ETA arm window (risk of long-approach publish / battery) | P1 | Arm ≤3 min ETA or 2 km buffer outside 1127 m | CODE committed (Phase B) | PHYSICAL_OPEN |
| C-BOOK-01 | Finding / assigned map reliability on Samsung + booking confirmation latency | P0 | Preserve samsung flash / book-sequence / pin-framing locks; **local `create-trip-after-payment` P0 optimisation**: parallelised 3 serial pre-flight reads (`identity`, `service_areas`, `gateway`) in `Promise.all` (pending Edge deploy approval) | CODE_READY (locks PASS; Edge deploy gated) | 14d/30d prod: `edge_create_trip_after_payment` (n=77) p50 2.36 s / p95 5.74 s / p99 25.37 s; `customer_booking_to_active_screen` (n=120) p50 8.14 s / p95 26.16 s |
| C-PAY-01 | Payment hold / capture clarity under fare change + Google Pay preauth bind reliability | P0 | Revolut incremental auth SSOT; no Stripe; `create-preauth-payment-intent` **v560** live (`GPAY_PREAUTH_BUNDLE_OK`, 0 recurrences); **2026-12-09 16:33Z:** 0 post-v560 Google Pay sessions yet (latest GPay 2026-12-08 06:04Z; 2026-12-09 sessions were card) | LIVE_VERIFIED (v560); monitor first post-v560 Google Pay booking | `edge_confirm_revolut_payment` (n=142) p50 245.5 ms / p95 1.53 s; `edge_create_preauth_payment_intent` (n=125) p50 1.28 s / p95 8.92 s; GPay **PHYSICAL_OPEN** |
| C-NOTIF-01 | Heads-up / alert sound Admin remaps | P1 | Admin-authoritative channels | CODE_READY recent OTAs | PHYSICAL_OPEN |
| C-OTA-01 | Cold-start-only OTA adoption lag | P1 | Cold-start-only lock preserved; verified `CustomerOtaPendingNoticeHost` & `DriverOtaPendingNoticeHost` read `Updates.useUpdates().downloadedUpdate?.manifest` (**pending** update `otaCritical`, never `currentlyRunning`); live `u.expo.dev` manifests confirm `otaCritical: true` on Customer `cb4be33` and Driver `894aec2` | OTA_PUBLISHED (metadata verified) | Driver `894aec2`: 2 active; Customer `cb4be33`: 0 active; **PHYSICAL_OPEN** |

### 4.2 Driver

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| D-OFF-01 | Offer card lag after heads-up (MK-261208-003) + accept RTT | P0 | Provisional card + authoritative Accept + ghost RT repair; **local `accept-offer` P0 optimisation**: folded serial `holdTrip` lookup into `preRpcTasks` `Promise.all` (pending Edge deploy approval) | CODE_READY (Edge deploy gated) | 14d `ride_offers` `created_at→delivered_at` RT (n=90) p50 2.29 s / p95 4.37 s, Push (n=16) p50 3.32 s / p95 14.91 s; 30d `driver_offer_receive_to_card` (n=117) p50 437 ms / p95 4.14 s; `driver_accept_ride` (n=56) p50 1.86 s / p95 2.62 s / p99 5.21 s |
| D-OFF-02 | Accept stuck disabled on provisional / lock-screen | P0 | Card + lock-screen Accept gates | CODE `7392a6e` / cherry-pick | `driver_accept_tap_to_feedback` p50 0 ms; **PHYSICAL_OPEN** |
| D-JOB-01 | Scheduled Jobs list flicker / multi refresh owners | P0 | Single soft-refresh SSOT | CODE on compat OTA | `driver_scheduled_accept` (n=17) p50 1.32 s / p95 2.24 s; **PHYSICAL_OPEN** |
| D-LOC-01 | Customer green marker missing / latency (consume side) | P0 | Driver `894aec2` live (2 devices); local hardening committed (stale-channel `CLOSED` guard, exponential rebind backoff `8→60 s`, no error-loop trailing RPC, independent latency telemetry) | OTA `894aec2` live; local hardening committed | MK-261209-001 baseline 4.447 s; post-`894aec2` genuine trip **PHYSICAL_OPEN** |
| D-NAV-01 | Roundabout hold / camera ViewTag safety + collapsible active-trip card camera-conflict | P1 | Roundabout exit + `safeSetCamera` + zero-fade cancel sheet live on `894aec2`; **2026-12-09 audit & local fix:** `useActiveTripCardExpansion` adds `isAnimating` gate (suppresses mid-animation `onCardLayout`/`activeCardTopY` camera conflicts) + `collapseForLegStart()` latches `autoExpandedLegKey: prev.legKey` to prevent outgoing-leg 900 ft bounce | OTA `894aec2` live; card animation/bounce fix committed locally | Physical verification across all 5 phases (`arrive`, `start`, `arrived_stop`, `drive_next`, `complete`) **PHYSICAL_OPEN** |
| D-MEM-01 | Long-session / cached CPU (worklets idle frame) | P0 | Worklets idle frame-loop lock — never soften | PASS (lock) | Endurance PHYSICAL_OPEN |
| D-AUTH-01 | False sign-out / device replacement UX | P0 | Single-device session lock | POLICY_LOCKED | PHYSICAL_OPEN |
| D-DOC-01 | Document gate spin / soft-blocker UX | P0 | Document gating lock | POLICY_LOCKED | — |
| D-HEAT-01 | No Uber/Bolt-style demand heatmap | P2 | Optional later; not before P0s | OPEN | — |
| D-DEST-01 | Destination filter / destination mode | P2 | Optional later | OPEN | — |
| D-EARN-01 | Earnings goals / quests UX depth | P2 | Wallet exists; deepen after P0 | OPEN | — |

### 4.3 Dispatch / Backend (Admin-adjacent)

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| B-DISP-01 | Wave TTL vs search-window clarity (MK-261209-001 45 s verification) | P1 | **Verified authoritative in `dispatch_settings` (all 4 rows identical):** `max_driver_find_time_minutes = 6` (6-minute total search TTL across rounds/waves), `wave1_offer_expiry_seconds = 45`, `wave2_offer_expiry_seconds = 30`, `wave3_offer_expiry_seconds = 30` (`wave1=11, wave2=14, wave3=18`, 3 waves/round). 45 s on Wave 1 is approved per-wave expiry, not a change to the 6-minute booking TTL. No policy altered | VERIFIED_LOCKED | 4/4 `dispatch_settings` rows verified 2026-12-09 |
| B-JIT-01 | Scheduled exclusive activation two-step race & full 45s countdown | P0 | **Audit of v687 confirmed two-step race:** `ride_offers` `AFTER INSERT` push/audit triggers (`tr_send_push_on_ride_offer_insert`) + Realtime fire BEFORE Step 2 alignment `UPDATE` (unchecked error) and Step 3 `trips` CAS. **Permanent atomic DB RPC prepared locally** (`20261209170000_arm_scheduled_exclusive_activation_atomic_rpc.sql` + `runConfirmedJitActivationPass.ts` caller with safe fallback): locks `trips FOR UPDATE` first, stamps single Postgres `clock_timestamp()`, arms `trips` + inserts `ride_offers` atomically | CODE_READY (migration + Edge deploy pending separate approval); v687 live (0 activations since 14:58Z) | Post-v687 / post-atomic genuine activation **PHYSICAL_OPEN** |
| B-RT-01 | Ghost Realtime SUBSCRIBED | P0 | Never-delivered + push force repair | CODE Driver | PHYSICAL_OPEN |
| B-PAY-01 | Capture / incremental auth edge cases | P0 | Revolut SSOT locks | CODE | PHYSICAL_OPEN |
| B-CPU-01 | Shared CPU pressure from `restore-active-trip` & `expire-offers` | P0 | Audit hot paths: `edge_restore_active_trip` highest volume (n=17,242, p50 318 ms, p95 1.25 s); `edge_expire_offers` heavy tail (n=113, p50 10.56 s, p95 66.47 s, p99 157.61 s) | AUDIT_IN_PROGRESS | 30d production baselines recorded 2026-12-09 |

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
7. **P2 differentiators** (heatmap, destination mode, Corporate/Guest) only after P0/P1 PASS.  
8. **Phase D** remains assessment only unless separately approved.

---

## 6. Register maintenance

- Owner or programme lead updates **Impl status** and **Measured** when evidence lands (commit SHA, OTA IDs, p50/p95/p99).  
- New production incidents get a row within 24 h of triage.  
- Do not mark `PASS` without physical-device evidence for latency/reliability claims.  
- Repo pointers must stay 1:1 with this SSOT; avoid duplicate competing registers.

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

*End of programme charter + register (2026-12-08 baseline).*
