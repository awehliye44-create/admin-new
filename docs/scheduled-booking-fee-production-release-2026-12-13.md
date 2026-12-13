# Scheduled booking fee — production release (toggles OFF)

**Date:** 2026-12-13  
**Approval:** Owner production release with every SA toggle OFF; fee activation separate.

## Deployed commits

| Repo | Branch | Commit | Notes |
|---|---|---|---|
| admin-new | `main` | `bc429d55` | Feature + migration (timestamp later fixed) |
| admin-new | `main` | `628de886` | Migration renamed to `20270313130000` (avoid collision with existing `20270313120000`) |
| admin-new | `main` | `3b31922c` | Lock test path update — **Edge publish source** |
| admin-new | `main` | `5fbbe98e` | Edge publish-log + **Admin Pages deploy head** |
| onecab-customer-native | `master` | `a350e98` | Customer OTA source |

## Migration

- **Applied SQL:** `20270313130000_scheduled_booking_fee_ssot` (additive columns + validate trigger)
- **History:** repaired as applied under version `20270313130000` (name `scheduled_booking_fee_ssot`)
- **Note:** Timestamp `20270313120000` was already used on prod by `fare_negotiation_binding_counter_rebroadcast_gross`; SQL was applied directly then history repaired under the unique version.

### Post-apply verification

| Check | Result |
|---|---|
| `service_areas.scheduled_booking_fee_enabled` default | `false` |
| `service_areas.scheduled_booking_fee_pence` default | `0` |
| `trips.scheduled_booking_fee_pence` default | `0` |
| SA rows | 3 total, **0 enabled**, max pence **0** |
| Trips with non-zero fee snapshot | **0** / 1037 |
| Validate trigger | present |

Existing bookings retain agreed prices (snapshot column default 0; no requote).

## Edge Functions (project `thazislrdkjpvvghtvzo`)

| Slug | Pre → Post | Source SHA |
|---|---|---|
| `calculate-fare` | v446 → **v447** | `3b31922c` |
| `customer-receivable-booking-quote` | v65 → **v66** | `3b31922c` |
| `create-trip-after-payment` | v566 → **v567** | `3b31922c` |

Financial approval recorded: `OWNER-APPROVAL-2026-12-13-scheduled-booking-fee-prod-release-toggles-off`.

**Activation note:** Settlement helpers (`tripSettlement` / airport split) ship in these shared trees for CTAP/quote/fare. Broader settlement writers (e.g. `stop-workflow`, `finalize-trip-and-capture`) still treat missing fee as 0 while toggles stay OFF. Before enabling any SA toggle, redeploy settlement-critical functions that import the updated `_shared` settlement split if not already on this shared tree.

## Admin web

- **Workflow:** Deploy Admin Panel run [49129084886](https://github.com/awehliye44-create/admin-new/actions/runs/49129084886)
- **Conclusion:** success  
- **Head SHA:** `5fbbe98e`  
- **URL:** https://adminonecab.net  
- Fee controls live on Service Area Pricing → Fare Engine tab (all toggles remain OFF).

## Customer OTA

- **Publish:** `OTA_CRITICAL=1`, channel `production`, rollout **100%**, B2 bake preserved (`ENABLE_RESTORE_SOFT_SKIP_B2=1`, cohort **10%**)
- **Git:** `a350e98`
- **Publication:** SUCCESS for full installed runtime matrix (12 updates)
- **Device adoption:** **NOT verified on a physical device in this pass** (publication ≠ adoption). Cold-start-only apply; `otaCritical: true`.

| Platform | Runtime | Update group ID | Platform update ID |
|---|---|---|---|
| ios | 1.0.8(35) | `c4fc133c-aa80-467d-91bf-769e626b3ac0` | `01a27010-3ec9-7c04-8d3d-95d8723f3965` |
| android | 1.0.9(67) | `6e43d43e-a908-43b4-86a3-4ccf3176852d` | `01a27010-d932-71c9-8077-26e53b8c9715` |
| android | 1.0.9(66) | `ee611170-1abb-460a-92bc-453bcedc3642` | `01a27011-5682-7f50-a335-59d027091075` |
| ios | 1.0.7(33) | `92f8b385-c850-4633-9e86-98178351ec43` | `01a27011-c92d-7a40-b34a-6333c4b176f1` |
| ios | 1.0.7(32) | `91639b4e-ea19-4845-8bed-f9df1f9ec9e0` | `01a27012-3d98-7f60-8e47-cd8f69283f4d` |
| ios | 1.0.6(31) | `9acc983a-712b-4533-a6cd-df180d81d4b1` | `01a27012-b023-7de9-957b-4b9bf4a550fd` |
| ios | 1.0.6(24) | `1f85c58e-70cd-40c3-9898-d0a9816125d1` | `01a27013-2480-7a63-876d-f37008dc4e64` |
| android | 1.0.6(46) | `b27b0fda-fb49-4703-ac5c-ae097246e333` | `01a27013-9aa0-7e36-a84f-5d6deb728d23` |
| android | 1.0.7(60) | `fd163369-ce59-45c0-b715-7749b9f79d37` | `01a27014-0d38-7521-8bd6-08e4b3b6b7d3` |
| android | 1.0.9(63) | `4edc6466-1358-4cdb-88dc-bf3c73f65b02` | `01a27014-806e-787d-9648-8701ecc6f840` |
| android | 1.0.9(64) | `67270ee1-ed1f-40d9-9bcf-119240ac7fa8` | `01a27014-f758-739e-b7f5-260576aec85b` |
| android | 1.0.9(65) | `8f0be702-1cb0-4fd2-baee-918e6529c214` | `01a27015-6a55-73f6-97ae-f658a4126a7e` |

Older Customer builds without capability `scheduled_booking_fee_v1` continue to quote/book with **£0** fee even if a toggle were later enabled.

## Verification

### Production (toggles OFF) — done

- All SA toggles OFF / pence 0
- No trips with non-zero fee snapshot
- Edge versions advanced as above
- Admin deploy success (fee UI present, inactive)
- OTA published across compatibility matrix

### Staging fee-ON matrix — not executed live

No non-prod Supabase project is configured (`.env.staging.example` only). Fee-ON behaviour is covered by Deno/Jest locks (`scheduledBookingFeeSSOT.test.ts`, Customer Fare Details / capability tests). Do **not** enable any production SA toggle without a separate activation approval and settlement-edge readiness check.

## Rollback (compatible)

1. Keep all SA toggles OFF (already true).
2. Edge: `scripts/publish-edge-functions.sh --rollback-to <pre-release-sha> --slugs calculate-fare,customer-receivable-booking-quote,create-trip-after-payment ...`
3. Customer OTA: `eas update:rollback --branch production --runtime-version "<runtime>" --platform <ios|android>`
4. Admin: redeploy prior `main` SHA via Deploy Admin Panel
5. Migration columns are additive/default-0 — leave in place; do not drop in emergency
