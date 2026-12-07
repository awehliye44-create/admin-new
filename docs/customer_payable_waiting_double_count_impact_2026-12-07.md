# Customer payable — waiting charge double count: impact report and proposed correction (2026-12-07)

Directive 2026-12-07 10:23 §2. Read-only audit; nothing deployed, no ledger / invoice / transaction changes.
Proposed correction: PR [#152](https://github.com/awehliye44-create/admin-new/pull/152) (draft, branch
`fix/customer-payable-waiting-once`, **not merged**).

## 1. Defect

`supabase/functions/_shared/extraPaymentRecoverySSOT.ts` → `resolveCustomerPayablePenceForAudit` (introduced
`5d389b6d3`, 2026-08-31, "Fix Trip History shortfall for discounted fares"). When an explicit discount exists and the
customer-fare branch does not return (which is the case whenever `final_customer_fare + waiting + tip` equals the
settlement total), the discount branch returns `final_fare_pence + waiting + tip`. `final_fare_pence` already
contains the waiting charge, so waiting is counted twice.

MK-260716-016: 989 (post-discount ride) + 399 waiting = `final_fare_pence` 1388 → resolver 1388 + 399 = **1787**.

## 2. Authoritative field semantics (from production rows, not assumed)

207 completed trips examined (all with a fare field), bounded single query on `trips`.

| Field | Meaning | Evidence |
|---|---|---|
| `final_customer_fare_pence` | post-discount ride fare, excludes waiting, excludes tip | 14/14 completed trips with waiting: `final_fare = final_customer + waiting`; 9/9 tipped trips: capture = `final_fare + tip` |
| `final_fare_pence` | post-discount ride fare **including** waiting; modification deltas folded in | same 14/14; MK-261125-001 631 = 500 + 131 modification |
| `gross_fare_pence` | pre-discount fare | 29 discounted trips: gross − discount = final |
| Aug-2026 variant (3 trips: MK-260818-004, MK-260824-001, MK-260824-004) | `final_fare_pence` carries the **gross** (500) and `final_customer_fare_pence` the post-discount fare (480); capture = 480 | handled correctly by the customer-fare branch (480 < 500) |
| Legacy (3 trips, Aug-04) | `final_fare_pence` NULL, `final_customer_fare_pence` set, no sessions, `completed_at` NULL | resolver returns 0 (settlement basis absent); invoice layer falls back to 840 → PAYMENT_PENDING. Pre-existing, no money, not part of this defect |
| `tip_pence` / `tip_amount_pence` | on top of fare, never inside `final_fare` | 9/9 |
| `airport_charge_pence`, `extras_pence`, `other_pass_through_charges_pence`, `voucher_discount_pence`, `wallet_applied_pence`, `arrival_cancellation_fee`, `late_cancel_fee_pence` | never non-zero on a completed trip | 0 rows |
| `customer_modification_charge_pence` / `modification_delta_pence` | already inside `final_fare` / `final_customer_fare` | 5 trips, e.g. 631 = 500 + 131; MK-260815-029 982 captured → 266 refunded → net 716 = final |
| Refunds | `payment_sessions.refunded_amount_pence`; net = captured − refunded compared with payable | MK-260719-006 780 − 253 = 527 = final; MK-260815-029 982 − 266 = 716 = final |
| Recovery payments | capture lives on the `PAYMENT_RECOVERY` session; `collectCaptureFacts` sums all sessions by trip | MK-260805-008 793 |
| Cancelled / no-show | payable is the fee (`no_show_charge_pence`, `cancellation_fee_pence`); `admin-get-trip-payment-state` bypasses the resolver for those sources; `final_fare_pence` often 0 | 578 cancelled, 6 no-show — not affected by this defect |

Exactly-once failure condition: **completed trip, explicit discount > 0, waiting > 0, and the resolver called without
a matching `capturedPence`**. All other combinations (tip, modification, refund, recovery, airport, Aug-2026 gross
shape) resolve correctly before and after the fix.

## 3. Affected trips (all historical, all completed)

| Trip | Final fare | Waiting | Discount | Captured (net) | Resolver today (no capture evidence) | Live invoice state today | Correct |
|---|---:|---:|---:|---:|---:|---|---|
| MK-260708-008 | 698 | 18 | 20 | 698 | 716 | PARTIALLY_PAID, outstanding 18 | FULLY_PAID |
| MK-260716-012 | 512 | 32 | 20 | 512 | 544 | PARTIALLY_PAID, outstanding 32 | FULLY_PAID |
| MK-260716-016 | 1388 | 399 | 32 | 0 (written off) | 1787 | PAYMENT_FAILED, outstanding 1787 | PAYMENT_FAILED, outstanding 1388 |
| MK-260716-017 | 1055 | 66 | 32 | 1055 | 1121 | PARTIALLY_PAID, outstanding 66 | FULLY_PAID |
| MK-260719-006 | 527 | 47 | 20 | 780 − 253 = 527 | 574 | PARTIALLY_REFUNDED, outstanding 47 | FULLY_PAID |
| MK-260808-053 | 457 | 7 | 50 | 450 | 464 | PARTIALLY_PAID, outstanding 14 | PARTIALLY_PAID, outstanding 7 (genuine 7p under-capture) |
| MK-260815-028 | 800 | 12 | 87 | 800 | 812 | PARTIALLY_PAID, outstanding 12 | FULLY_PAID (stored classification FULLY_PAID) |

No completed trip since the invoice-path change (07:00 UTC) has discount + waiting (1 completion since, no discount).

## 4. Consumers and impact

| Consumer | Calls resolver with | Impact | Money / ledger effect |
|---|---|---|---|
| `tripInvoicePaymentStateSSOT.resolveFinalFarePence` (since `25508464`, 07:00 UTC today; deployed in `customer-trip-invoice` v161, `send-trip-receipt` v103, `sweep-pending-trip-invoices` v134 at 07:02–07:06) | `capturedPence: null` always | **Customer-facing.** Any future completed trip with promo + waiting would receive an invoice email titled "— partially paid" with a phantom outstanding equal to the waiting charge; `customer-trip-invoice` recomputes live for the 6 collected historical trips above. Existing PDFs are not regenerated (`invoice_generated_at` set). | none |
| `admin-get-trip-payment-state` | `capturedPence = captured_pence` | Correct for collected trips (capture matches customer fare). Inflated `customer_payable_pence` only for uncollected trips (MK-260716-016 shows 1787). Display only; no writes. | none |
| `financeSettlementSummary` (admin-finance-settlement-summary, admin-finance-reconciliation, finance-backend-audit-v1, admin-get-trips-capture-ssot) | session capture | Correct for collected trips; inflated outstanding for uncollected (MK-260716-016 1787 vs 1388) in reconciliation reporting. No writes. | none |
| Captures / increments / receivables / driver earnings / settlement | do **not** call the resolver (`computeSettlementTotalPence` + `resolveExtraPaymentChargePence`, ledger helpers) | not affected | none |

Driver earnings and settlement: `driver_net_pence` / `commission_pence` derive from fare fields, not from the
resolver; ledger rows for the 7 trips are consistent with their final fares. No regeneration or reversal needed.

## 5. Proposed correction (PR #152 — review before merge; nothing deployed)

In the discount branch, add waiting to `final_fare_pence` only when the row demonstrably excludes it
(`final_customer_fare > 0 && final_fare < final_customer_fare + waiting − 1p`); otherwise `final_fare_pence` is used
as the waiting-inclusive basis it already is. Eleven behavioural tests
(`supabase/tests/_shared/customerPayableWaitingOnceLock.test.ts`) prove fare, waiting, tip, modification, arrival
extra and refund are each counted once across the current shape, the Aug-2026 gross shape and the legacy
"waiting outside final_fare" shape, plus the 7-trip production golden set. Re-running the resolver over all 207
completed trips with the patch: 205 equal the expected payable; the 2 remaining are the Aug-04 legacy NULL-fare rows
(unchanged behaviour). Existing suites: CI Deno set 455/455, vitest `tripInvoicePaymentStateSSOT` 21/21.

Deployment, if approved, is via the controlled publisher only (financial approval required) for the 8 consumer
slugs listed in the PR. No invoice regeneration, ledger change or transaction is proposed.

## 6. Observations outside this defect (no action — frozen)

- MK-260808-053 (450 vs 457) and MK-260808-037 (450 vs 561): genuine historical under-captures of the waiting charge
  (7p, 111p); correctly reported as shortfall by the fixed resolver.
- MK-260804-002 / MK-260804-007: completed rows with NULL `final_fare_pence`, NULL `completed_at`, no payment session.
