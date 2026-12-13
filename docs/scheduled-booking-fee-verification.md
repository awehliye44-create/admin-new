# Scheduled booking fee — verification report

**Status:** Production release approved with **every SA toggle OFF**. Fee activation remains a separate decision.

## What shipped

### admin-new
- Migration `supabase/migrations/20270313120000_scheduled_booking_fee_ssot.sql`
  - `service_areas.scheduled_booking_fee_enabled` default `false`
  - `service_areas.scheduled_booking_fee_pence` default `0` (+ CHECK / validate trigger)
  - `trips.scheduled_booking_fee_pence` snapshot default `0`
- SSOT `supabase/functions/_shared/scheduledBookingFeeSSOT.ts`
- Admin UI on Service Area Pricing (Fare Engine tab): toggle + GBP amount
- `calculate-fare`: scheduled + capability + SA enabled → fee once on customer total / fareDetails / artifact gross
- Opaque booking quote: server includes fee in `trip_fare_pence` / auth basis; client claim ignored
- CTAP / airport split stamp: persists `trips.scheduled_booking_fee_pence` from quote evidence
- Platform retention: fee in customer payable; out of commissionable; **not** added to `driver_net` (unlike airport)

### onecab-customer-native (`master`)
- Capability `scheduled_booking_fee_v1` on calculate-fare + opaque quote when `bookingMode === 'scheduled'`
- Maps `scheduledBookingFeePence`; Fare Details line **Scheduled booking fee**
- No OTA / publish

## Manual matrix (report only — not executed against prod)

| Case | Expected |
|---|---|
| Book now | Fee £0 always |
| Book Schedule, SA disabled | Fee £0 |
| Book Schedule, SA enabled + capable build | Fixed SA pence once in list, Fare Details, opaque quote, preauth |
| Old / non-capable client | Fee £0 even if SA toggle were on |
| Two SAs with different pence | Each SA amount applies only for that SA |
| Existing confirmed trips | Snapshot unchanged when Admin later toggles |
| Edit / re-quote | New quote uses current SA; confirmed trip keeps snapshot |
| Promo / voucher | Discount on gross that already includes fee; fee still platform-retained |
| Scheduled → instant convert | No requote / no double-add; snapshot stays |
| Rematch | Same trip id / locked totals; fee not reapplied |
| Cancellation / refund | Fee rides inside existing locked payable / refund rules |

## Activation hold

Do **not** without explicit approval:
1. Apply migration to production
2. Deploy Edge functions (`calculate-fare`, `customer-receivable-booking-quote`, CTAP-related)
3. Customer OTA
4. Enable any service-area Scheduled booking fee toggle

## Locks

- `supabase/functions/_shared/scheduledBookingFeeSSOT.test.ts`
- `supabase/tests/_shared/scheduledBookingFeeLock.test.ts`
- Customer: `scheduledBookingFeeCapability.test.ts`, Fare Details unit coverage

If locks fail, fix the code — never delete or soften them.
