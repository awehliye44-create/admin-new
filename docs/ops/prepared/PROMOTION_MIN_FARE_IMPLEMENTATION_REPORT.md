# Promotion configuration, eligibility & redemption — implementation report

**Status:** Implementation complete in source. **Not deployed.** Live MKWELCOME 4 config **not applied.**  
**Scope:** Future bookings only. No historical trip / settlement / wallet backfill.

---

## 1. What was implemented

### Admin (`admin-new`)

| Area | Change |
|---|---|
| Currency inputs | `OfferFormDialog` Discount tab: min fare + max cap entered in **£ GBP**; saved as integer pence via `gbpMajorToPence`. Edit path uses `penceToGbpMajor` for reload. Fixed discount stays GBP major; percent stays %. |
| Terms sync | `offerFinancialTerms.ts` auto-builds financial terms + banner subtitle from structured fields. Eligibility tab shows read-only financial terms; optional non-financial `extra_terms` only. Save overwrites conflicting free-text money claims. |
| Personal vouchers | Dialog clarifies per-voucher **Minimum ride fare (£)**; `0` = no minimum. Stored as GBP major (existing column); Edge converts ×100 for eligibility. |

### Backend / Edge (`admin-new/supabase`)

| Area | Change |
|---|---|
| Ride-fare SSOT | `promotionEligibleRideFareSSOT.ts` — eligible base = trip/ride fare; strips airport + scheduled booking fee from gross. |
| Quotes / opaque | `serverBookingDiscountSSOT` + `serverBookingQuoteIssue` resolve discounts on ride fare only. |
| `get-active-offer` | Returns `reason: min_fare_not_met` + dynamic `min_fare_required_message` when otherwise eligible. |
| `create-ride` | Never trusts client `discount_amount`. Resolves personal voucher / global offer on ride fare; consume-before-stamp; strips stamp if consume fails. |
| CTAP | `bookingPostCommit` consumes campaign offer via `consumeOfferForTrip` **before** discount stamp; same ride-fare base. |
| Atomic redemption | Migration `20270418140000_offer_redemption_consume_atomic.sql` — `consume_offer_for_trip` with `FOR UPDATE`, unique (offer, trip), usage limit, idempotent retries. |
| Financial integrity | Unchanged: `platform_promotion_subsidy_pence` / pre-promotion commission base — driver earnings not reduced by promo. |

### Customer (`onecab-customer-native`)

| Area | Change |
|---|---|
| Quote / offer map | `OfferPreview` includes `minFarePence`, `minFareRequiredMessage`, `reason`. |
| Choose Ride | Banner shows configured minimum; when `min_fare_not_met`, shows *“A minimum ride fare of £X.XX is required…”*. |
| Fare base | `useRideQuote` passes ride fare (airport + scheduled fee stripped) into `fetchActiveOffer`. |

---

## 2. MKWELCOME 4 — prepared only

File: `docs/ops/prepared/mkwelcome-4-min-fare-correction.PREPARED.sql`

| Field | Intended |
|---|---|
| `discount_value` | `5.00` |
| `min_fare_pence` | `1500` |
| `max_discount_pence` | `500` |
| Customer subtitle / terms | Synced to £5 off + £15.00 minimum |

**Do not apply until explicit owner approval.** Does not touch other campaigns.

---

## 3. Regression tests (run locally)

### Deno (admin-new) — **19 passed**

```bash
deno test --no-check --allow-read \
  supabase/tests/_shared/promotionEligibleRideFareSSOT.test.ts \
  supabase/tests/_shared/promotionMinFareAndRedemptionLock.test.ts \
  supabase/tests/_shared/personalVoucherPlatformFundedLock.test.ts
```

Covers: £14.99 / £15.00 / £15.01 boundaries; airport + scheduled fee exclusion; percent cap; create-ride client discount distrust; CTAP consume-before-stamp; atomic SQL; Admin GBP↔pence + terms; settlement subsidy lock; personal voucher platform-funded.

### Jest (Customer) — **59 passed** (matched suites)

```bash
npm test -- --testPathPattern='promotionMinFareTransparencyLock|quoteClients.test|fareDetailsDisplay.test'
```

Covers: min-fare transparency lock; `min_fare_not_met` mapping; fare display defaults.

### Admin vitest note

`npm test -- src/lib/offerFinancialTerms.test.ts` requires local `node_modules` (vitest). Pure helpers also verified via Deno boundary tests + source lock. File present: `src/lib/offerFinancialTerms.test.ts`.

---

## 4. Deployment order (when approved)

1. **DB** — apply `20270418140000_offer_redemption_consume_atomic.sql` (if not already on prod).  
2. **Edge** — deploy: `get-active-offer`, `create-ride`, `create-trip-after-payment`, opaque quote / preauth paths that import `_shared` (`serverBookingDiscountSSOT`, `promotionEligibleRideFareSSOT`, `consumeOfferForTrip`, `resolve-offer`, `resolve-personal-voucher`).  
3. **Admin** — ship Admin UI build (`OfferFormDialog` + `offerFinancialTerms`).  
4. **Customer OTA** — JS-only OTA (Choose Ride / offerClient / useRideQuote). No Driver / no native rebuild required for this scope.  
5. **Only after explicit approval** — run prepared MKWELCOME 4 SQL.  
6. Physical smoke: quote at £14.99 (blocked), £15.00 / £15.01 (discount), airport trip with ride &lt; min, card CTAP redemption row + subsidy, driver net unchanged.

---

## 5. Explicit non-goals (honoured)

- No historical trip recalculation, settlement rewrite, or wallet/payout backfill.  
- No silent edits to other campaign configs.  
- No live MKWELCOME 4 apply in this session.  
- No EAS / production deploy in this session.
