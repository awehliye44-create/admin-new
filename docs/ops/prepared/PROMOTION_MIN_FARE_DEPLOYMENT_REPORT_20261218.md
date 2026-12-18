# Deployment report — promotion min-fare / redemption safeguards (2026-12-18)

**Verdict: production deployed. Physical iOS/Android booking E2E not completed** (no Android connected; iPhone listed but booking path not exercised in this session).

Scope: future bookings only. No historical backfill. No Driver OTA / native rebuild.

---

## Sequence completed

| Step | Result |
|---|---|
| 1. Merge Admin PR #177 | **PASS** — `d08ceb39` (CI green; no force-merge) |
| 2. DB migration `20270418140000` | **PASS** — guarded single-file apply; recorded in `schema_migrations` |
| 3. Edge Functions | **PASS** — all 6 slugs from `d08ceb39` |
| 4. Admin Panel | **PASS** — GitHub Pages deploy on merge (`50290613892`) |
| 5. Customer OTAs | **PASS** — full 14-runtime MATRIX @ `65c6e8b` (resumed after Expo DNS flakes) |
| 6. MKWELCOME 4 correction | **PASS** — live config verified |
| 7. Physical E2E | **BLOCKED** — no Android USB device; booking E2E not run |

Publish-log PR #178 merged → `2f21372b` on `main`.

---

## Database

- Migration: `20270418140000_offer_redemption_consume_atomic`
- Objects: `consume_offer_for_trip(...)`, unique index `idx_offer_redemptions_offer_trip_unique`
- Rollback ready: `supabase/migrations/rollback/rollback_20270418140000_offer_redemption_consume_atomic.sql`
- Pre-apply: 0 duplicate applied (offer_id, trip_id) pairs
- Local PG proof: sequential 7/7 + parallel race **CONCURRENT_PASS** (usage_limit=1 → exactly one success)
- Pre-promotion fare SSOT still present: `resolve_trip_pre_promotion_ride_fare_pence`

---

## Edge (src `d08ceb39`)

| Slug | Version |
|---|---|
| create-ride | v900 → **v901** |
| create-trip-after-payment | v568 → **v569** |
| get-active-offer | v340 → **v342** |
| customer-receivable-booking-quote | v72 → **v73** |
| create-preauth-payment-intent | v576 → **v577** |
| validate-personal-voucher | v317 → **v318** |

Financial approval: `owner-approved-2026-12-18-promo-min-fare-redeploy`

---

## Admin

- GitHub Pages deploy: success on PR #177 merge
- GBP min fare / max cap inputs + auto financial terms shipped in `d08ceb39`

---

## Customer OTA (`65c6e8b`)

Published (production channel), all MATRIX rows:

| Platform | Runtimes |
|---|---|
| iOS | 1.0.9(36), 1.0.8(35), 1.0.7(33), 1.0.7(32), 1.0.6(31), 1.0.6(24) |
| Android | 1.0.9(68), 1.0.9(67), 1.0.9(66), 1.0.9(65), 1.0.9(64), 1.0.9(63), 1.0.7(60), 1.0.6(46) |

Canonical publish log: `.git/onecab-publish-log/20261218T132506Z-ok-65c6e8b6a6fa.json`  
`OTA_ALLOW_NEARBY_MAP=1` (same owner-gated hold as earlier 2026-12-18 promo integrity OTA).

---

## MKWELCOME 4 (explicitly approved)

| Field | Live value |
|---|---|
| id | `cb535bc5-39a7-4150-91ff-70feaede4dff` |
| code | `MKWELCOME  4` |
| discount_value | `5.00` |
| min_fare_pence | **1500** (£15.00) |
| max_discount_pence | **500** (£5.00) |
| banner_subtitle | `£5.00 off your ride. Minimum ride fare: £15.00` |

SQL boundary check on live config: £14.99 → 0 discount; £15.00 / £15.01 → 500p.

Other campaigns: not rewritten (update pinned to this id + code).

---

## Financial integrity (preserved)

- Campaign + personal voucher remain **100% ONECAB-funded** via `platform_promotion_subsidy_pence` / settlement SSOT
- Driver net / commissionable base uses pre-promotion ride fare (`resolve_trip_pre_promotion_ride_fare_pence`)
- Consume-before-stamp on CTAP + create-ride; failed consume does not leave a discounted booking without redemption

---

## Open — physical verification

Required before marking production-verified:

1. Cold-start Customer on iOS + Android to adopt OTA `65c6e8b`
2. Choose Ride: fare &lt; £15 → min-fare message; ≥ £15 → £5 off
3. Airport / scheduled fee: extras excluded from min-fare base
4. Card CTAP: one `offer_redemptions` row; subsidy in Financial Reconciliation; driver net unchanged
5. Personal voucher with its own min fare still enforced independently

**Blocker now:** no Android device attached (`adb devices` empty). `admin’s iPhone` appeared in xctrace list but end-to-end booking was not executed in this session.
