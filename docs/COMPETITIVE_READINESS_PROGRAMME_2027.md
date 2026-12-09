# ONECAB Competitive Readiness Programme 2027

**Market focus:** Milton Keynes first, then expansion.  
**Target competitive readiness:** **1 February 2027**  
**Benchmarks:** Uber + Bolt (public documentation + legitimate physical-device testing only)  
**SSOT register:** this document  
**Last updated:** 2026-12-09 (13:15 UTC)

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
| C-LOC-01 | Live pickup share unreliable when app backgrounded / locked (MK-261208-001/004) | P0 | Phase A FG recovery OTA published (Customer `fb3f22d`/`a4f3833`, Driver `bf648c0`); Phase B arm 2 km/ETA≤3 min + pause/privacy + open-app prompt; Phase C When-In-Use BG standby + location FGS (no Always / ACCESS_BACKGROUND_LOCATION) + scheduled waiting guard (`45 min` lead matching JIT window) + native-verified in-place `setOptions` standby→active upgrade (iOS `EXLocationTaskConsumer` / Android `LocationTaskConsumer` — no duplicate session / no FGS stop) + immediate one-shot publish; Phase D assessment only | A: OTA_PUBLISHED (**2/6** Driver active on Phase A; **0/3** Customer yet — cold-start-only); B/C: standby safeguards hardened + local native **iOS sim PASS** / **Android storeDebug PASS**; store/OTA for B/C gated | Adoption PHYSICAL_OPEN; hardware E2E PHYSICAL_OPEN — **not resolved** |
| C-LOC-02 | No Uber-like pause/settings control for “share with driver” | P1 | In-trip + Privacy & Security controls | CODE committed (Phase B) | PHYSICAL_OPEN |
| C-LOC-03 | No proximity/ETA arm window (risk of long-approach publish / battery) | P1 | Arm ≤3 min ETA or 2 km buffer outside 1127 m | CODE committed (Phase B) | PHYSICAL_OPEN |
| C-BOOK-01 | Finding / assigned map reliability on Samsung (locks exist; keep regression) | P0 | Preserve samsung flash / book-sequence / pin-framing locks | PASS (locks); PHYSICAL_OPEN ongoing | — |
| C-PAY-01 | Payment hold / capture clarity under fare change + Google Pay preauth bind reliability | P0 | Revolut incremental auth SSOT; no Stripe; Customer failure-unlock / same-screen payment-change / Google & Apple Pay / cancel-sheet locks PASS. **ACTIVE P0 FINDING (full 30d denominator):** 17 Google Pay sessions cancelled with `google_pay_attempt_bind_threw` (most recent **2026-12-08 04:48Z**, 2× consecutive attempts) + 7 `pending_payment` card sessions (last 2026-12-08 04:17Z) + 5 `ADDITIONAL_AUTHORISATION_FAILED_TERMINAL` & 2 `DECLINED` (Nov 20) — none surfaced in `payment_financial_operations` or `customer_payment_failure_notices` | IN_PROGRESS — **re-verify/redeploy `create-preauth-payment-intent` Google Pay attempt-bind path** (top P0 backend priority); 34/34 captures & 8/8 increments succeeded when preauth reached provider | PHYSICAL_OPEN |
| C-NOTIF-01 | Heads-up / alert sound Admin remaps | P1 | Admin-authoritative channels | CODE_READY recent OTAs | PHYSICAL_OPEN |
| C-OTA-01 | Cold-start-only OTA adoption lag | P1 | Preserve cold-start-only lock (no `reloadAsync`); `OTA_CRITICAL=1` standard for critical P0 OTAs; non-blocking Customer `CustomerOtaPendingNoticeHost` + `otaPendingNoticePolicy` parity with Driver | CODE_READY (policy locked) | PHYSICAL_OPEN |

### 4.2 Driver

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| D-OFF-01 | Offer card lag after heads-up (MK-261208-003) | P0 | Provisional card + authoritative Accept; ghost RT repair | CODE on compat OTA `e6759ed3` lineage | PHYSICAL_OPEN |
| D-OFF-02 | Accept stuck disabled on provisional / lock-screen | P0 | Card + lock-screen Accept gates | CODE `7392a6e` / cherry-pick | PHYSICAL_OPEN |
| D-JOB-01 | Scheduled Jobs list flicker / multi refresh owners | P0 | Single soft-refresh SSOT | CODE on compat OTA | PHYSICAL_OPEN |
| D-LOC-01 | Customer green marker missing (consume side) | P0 | Recovery + diagnostics + pulse (`8fcba36` / compat `bf648c0`) | OTA published (compat); adoption PHYSICAL_OPEN | PHYSICAL_OPEN — do not declare resolved |
| D-NAV-01 | Roundabout hold / camera ViewTag safety | P1 | Geometry-aware Mapbox roundabout exit progression (large MK rotary arc >80 m kept until exit, clears cleanly on straight exit road, bounded by next manoeuvre for closely spaced roundabouts) + mount-generation-safe `safeSetCamera` (legitimate errors logged, not suppressed) + yellow nav branding preserved | CODE_READY (master) | PHYSICAL_OPEN |
| D-MEM-01 | Long-session / cached CPU (worklets idle frame) | P0 | Worklets idle frame-loop lock — never soften | PASS (lock) | Endurance PHYSICAL_OPEN |
| D-AUTH-01 | False sign-out / device replacement UX | P0 | Single-device session lock | POLICY_LOCKED | PHYSICAL_OPEN |
| D-DOC-01 | Document gate spin / soft-blocker UX | P0 | Document gating lock | POLICY_LOCKED | — |
| D-HEAT-01 | No Uber/Bolt-style demand heatmap | P2 | Optional later; not before P0s | OPEN | — |
| D-DEST-01 | Destination filter / destination mode | P2 | Optional later | OPEN | — |
| D-EARN-01 | Earnings goals / quests UX depth | P2 | Wallet exists; deepen after P0 | OPEN | — |

### 4.3 Dispatch / Backend (Admin-adjacent)

| ID | Gap | Pri | Proposed repair | Impl status | Measured |
|---|---|---|---|---|---|
| B-DISP-01 | Wave TTL vs search-window clarity | P1 | Keep separate contracts; document ops | DOCUMENTED | — |
| B-JIT-01 | Scheduled exclusive activation presentation miss | P0 | Presentation ACK + ghost recovery; keep exclusions fair; investigate 1.1–1.6 s pre-insert `expires_at` skew (`43.4–43.9 s` effective window vs approved `45 s` contract) without changing policy | CODE_READY / PHYSICAL_OPEN (4/4 post-MK-261205-003 exclusive activations accepted on 1st offer; `offer_created → ack_at` p50 **1.17 s**, max **1.64 s**, `n=4`; driver decision `5.4–17.6 s`; 0 expiries) | `ack_at` p50 1.17 s (n=4); card-paint/accept physical OPEN |
| B-RT-01 | Ghost Realtime SUBSCRIBED | P0 | Never-delivered + push force repair | CODE Driver | PHYSICAL_OPEN |
| B-PAY-01 | Capture / incremental auth edge cases | P0 | Revolut SSOT locks | CODE | PHYSICAL_OPEN |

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
