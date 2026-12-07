# Historical payment sessions — read-only reconciliation (2026-12-07)

Scope (directive 07:32 UTC §1): 65 tripless `dispatching` / AUTHORISED payment sessions
and the completed trips whose payment session is CANCELLED / uncaptured. Read-only:
`supabase db query --linked`, `admin-get-trip-payment-state` (live Revolut order, no
writes), `admin-payment-sessions` `inspect_provider_order_id` (no writes). No sweep
change, capture, release, refund or financial write was performed. The in-progress
3210p hold was not touched.

## A. The 65 tripless `dispatching` sessions

| Fact | Evidence |
| --- | --- |
| Provider order ids | 0 of 65 are Revolut-shaped (`6a…` UUID). All are `smoke-order-<session>` / probe ids. `inspect_provider_order_id` on a sample → Revolut 404 (502 `[object Object]` at 07:36:47 is that probe). |
| Owners | every `user_id` absent from `auth.users` and `customers` (synthetic). |
| Age | created 2026-08-06 … 2026-09-04; none in the last 60 days. |
| Producer | `scripts/waitingGeofenceDeploySmoke.cjs` (lines 136–160 insert `payment_sessions` with `status: 'dispatching'`, `provider_order_id: smoke-order-…`, metadata `cursor_smoke`); cleanup only cancels trips. Plus ad-hoc probes with the same shape. No production code path writes `status='dispatching'`. |
| Why outside the stale-hold sweep | `sweep_revolut_stale_holds` targets provider-backed holds (AUTHORISED with a Revolut order and age bounds). These rows have no provider order and a non-hold status, so there is nothing to release at the provider — the exclusion is correct, not a gap. |
| New-booking exposure | none. Live bookings create sessions via the Revolut order path (`status` AUTHORISED / CAPTURED / CANCELLED with a real order id). The `dispatching` literal cannot be produced by Customer / Driver / Edge code. |

Classification: **test-fixture residue (local-state noise)**, not expired authorisations
and not missing collection.

Recommendations (each needs separate approval):

1. Delete / archive the 65 fixture rows (`metadata->>'cursor_smoke'` or
   `provider_order_id like 'smoke-order-%'`) in one traceable migration or admin SQL.
2. Make `waitingGeofenceDeploySmoke.cjs` cleanup remove its own `payment_sessions`
   rows, and add an ops detection for `payment_sessions` rows whose
   `provider_order_id` is not Revolut-shaped (count > 0 → warning) so fixtures cannot
   accumulate again.
3. Do **not** widen `sweep_revolut_stale_holds` eligibility — nothing real is missed.

## B. Completed trips with CANCELLED / uncaptured payment sessions (10 found)

Live Revolut state fetched per trip (`admin-get-trip-payment-state`). Amounts in pence.

| Trip | Date | Auth | Final fare | Live provider | Captured | Trip pay status | Wallet | Classification |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| MK-260716-005 | 07-16 | 780 | 480 | original order CANCELLED; recovery order `6a58fd16…` COMPLETED | 480 | captured | posted | **Collected** via PAYMENT_RECOVERY — cancelled session is the superseded original. Local drift only. |
| MK-260805-008 | 08-05 | 1093 | 793 | `6a733ca4…` cancelled; recovery `6a7375ac…` COMPLETED | 793 | captured | posted | **Collected** via recovery. Local drift only. |
| MK-260806-066 | 08-06 | 840 | 840 | no provider order (`smoke-nopreconf`) | 0 | authorized | — | Smoke fixture trip, no real money. |
| MK-260807-008 | 08-07 | 350 | 350 | CANCELLED | 0 | canceled | — | e2e test release (deliberate). |
| MK-260716-016 | 07-16 | 1089 | 1388 | CANCELLED (re-hold PENDING, shortfall 299) | 0 | recovery_required | — | **Genuine missing collection** (1388). Recovery flagged, never completed. |
| MK-260719-009 | 07-19 | 1140 | 840 | CANCELLED (hold cancelled 3 days after completion) | 0 | released | — | **Genuine missing collection** (840). Hold expired / released post-completion. |
| MK-260805-002 | 08-05 | 800 | 500 | CANCELLED | 0 | canceled | TRIP_EARNING_NET 425 + commission 75 posted | **Genuine missing collection** (500); driver paid. |
| MK-260805-003 | 08-05 | 1090 | 790 | CANCELLED | 0 | canceled | — | **Genuine missing collection** (790). |
| MK-260805-005 | 08-05 | 800 | 500 | CANCELLED | 0 | canceled | posted | **Genuine missing collection** (500); driver paid. |
| MK-260805-006 | 08-05 | 1081 | 781 | CANCELLED; recovery `6a737b47…` also cancelled | 0 | canceled | 664 / 117 posted | **Genuine missing collection** (781); driver paid. |

Totals: uncollected customer fares **4 799p** across six trips (Jul 16 – Aug 5);
driver earnings already posted on three of them (**1 514p** net) with no customer
collection. Zero recurrences since 2026-08-15 (post incremental-authorisation /
recovery-order architecture). All six authorisations are expired at the provider —
nothing is capturable from the original orders.

Lifecycle defect (historical): completion captured against a hold that had been
cancelled / expired, and the post-completion recovery path either was not triggered
(`canceled`) or stalled (`recovery_required`, shortfall re-hold never completed). The
current architecture (same-order incremental authorisation, `PAYMENT_RECOVERY`
sessions, `financial_outcome`, invoice payment gate) blocks this for new bookings; the
invoice block state introduced today keeps such trips out of invoice generation.

Recommendations (financial — require explicit approval, nothing executed):

1. Decide per trip: raise a customer-initiated recovery (new Revolut order via the
   existing PAYMENT_RECOVERY flow) or write off with `financial_outcome` set
   explicitly, so the invoice gate stops retrying them.
2. For the three trips with driver earnings posted and no collection, record the
   write-off decision in the ledger notes (no clawback proposed).
3. No code change to capture / sweep / refund paths. No backfill of `payment_status`.

## C. Status

- MK-260925-003 36p refund: still pending the Admin-panel execution (block state
  `payment_gate`, attempt 2, next bounded check 08:25 UTC). After execution the
  resolver should report FULLY_PAID and the next sweep tick generates the invoice.
- 3210p in-progress hold: untouched.
