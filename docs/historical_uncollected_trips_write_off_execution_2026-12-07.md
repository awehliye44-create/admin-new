# Historical uncollected trips — write-off execution (2026-12-07)

Approval: directive 2026-12-07 09:54 §1 (`HISTORICAL_UNCOLLECTED_WRITE_OFF`, six trips, 4799p) and §2
(MK-260805-008 pointer reconciliation). Scope restricted to the identified trips.

## 1. Pre-execution verification (accounting treatment / SSOT compatibility)

| Check | Result |
|---|---|
| Revenue recognition basis | `admin-finance-summary` customer revenue = `payments.captured_amount_pence`; ONECAB gross commission = `driver_wallet_ledger` `PLATFORM_COMMISSION`. Capture based. |
| Revenue recognised for the six trips | **0p.** No `payments` row and no `payment_sessions.captured_amount_pence > 0` for any of the six. |
| Proposed −4799p revenue adjustment | **Rejected — would subtract revenue that was never recognised.** `revenue_adjustment_pence = 0` recorded. |
| Write-off amount basis | `trips.final_fare_pence` (= `final_customer_fare_pence` + waiting charge). MK-260716-016: 989 + 399 waiting = 1388 (the `final_customer_fare_pence` 989 vs 1388 difference is the waiting charge by design, completion gate 20270301140000). Total 1388+840+500+790+500+781 = **4799p**. |
| Driver earnings / commission | Posted ledger rows preserved untouched: MK-260805-002 425/75, MK-260805-005 425/75, MK-260805-006 664/117 (TRIP_EARNING_NET / PLATFORM_COMMISSION). 1514p driver net was paid against fares never collected; 267p PLATFORM_COMMISSION is booked commission that was never cash-funded. No reversals (frozen). |
| Receivable mechanism | `customer_receivables.customer_id` → FK `customers(id)`. Both passenger identities (`ce4994da…` 95 trips, `eea40258…` 260 trips, Jul 7 – Sep 4 2026) **no longer exist** in `auth.users`, `profiles` or `customers`. A WAIVED receivable row is therefore structurally impossible (FK violation confirmed in a rolled-back dry run). |
| Automatic collection paths | `customer_receivable_reserve_for_preauth` / `sumOpenReceivableOutstandingForCustomer` read status `OPEN` keyed on `customers.id` — no identity, no path. Booking sessions all `cancelled`, `recovery_required = false`, `trips.outstanding_balance_pence = 0`, invoices already generated (`sweep-pending-trip-invoices` excludes `invoice_generated_at IS NOT NULL`). Nothing can collect these fares automatically. |
| Trip-level marker (`financial_outcome` / `invoice_payment_block_state`) | **Not applied.** `invoice_payment_block_state` CHECK only allows `payment_gate`; `financial_outcome` is read by 41 Edge modules. Introducing a new value is a frozen-architecture change and would alter the original trip record. |

## 2. What was executed

Migration `20270310186000_historical_uncollected_fare_write_off_six_trips.sql` (guarded per-file apply,
dry run with ROLLBACK first, then applied 2026-12-07 10:07:29 UTC):

- Per trip, asserts live values equal the approved facts (trip_code, status completed, passenger_id,
  `final_fare_pence`, `payment_status`, `capture_amount_pence` 0, `outstanding_balance_pence` 0, gbp,
  booking `payment_session_id` + status cancelled, no captured session, no `payments` row,
  no `customer_receivables` row, no `customers` row). Any drift aborts the whole transaction.
- Inserts **one** `admin_payment_audit` row per trip through the existing `finance_note` mechanism
  (`note_only: true`, before = after, `delta_pence = 0`) with `metadata.kind = HISTORICAL_UNCOLLECTED_WRITE_OFF`,
  `idempotency_key = historical_write_off:<trip_id>`, written-off pence, provider evidence (booking order id,
  authorised amount), posted driver net / commission, `revenue_adjustment_pence: 0`,
  `customer_charged: false`, `driver_earnings_reversed: false`, `collection_eligible: false`.
- Exactly once: refuses if any such row already exists for the six trips; migration version guard refuses re-apply (verified).

| Trip | Written off | audit row |
|---|---:|---|
| MK-260716-016 | 1388 | `baab8696-d3ab-42ec-b8f5-f05d4c5f7018` |
| MK-260719-009 | 840 | `9e1f1bbd-52eb-42a9-b184-72d18ac3f4c0` |
| MK-260805-002 | 500 | `5ddfa57d-db36-430c-a7d6-fbf854a51fae` |
| MK-260805-003 | 790 | `96d3c27b-1add-4829-ad5a-996aba0e2234` |
| MK-260805-005 | 500 | `acb61c22-0c0f-4781-b8e7-3d233fd9c7d2` |
| MK-260805-006 | 781 | `cd862cde-a2f5-405d-88b5-98cbef653d12` |
| **Total** | **4799** | 6 rows |

Post-apply: `trips` max `updated_at` 2026-08-29, `payment_sessions` max `updated_at` 2026-08-08 (untouched);
`driver_wallet_ledger` rows unchanged; `customer_receivables` count unchanged (2). No customer charge,
authorisation, capture, refund or driver reversal.

## 3. MK-260805-008 / MK-260716-005 (§2)

The proposed pointer rewrite (`trips.payment_session_id` → recovery session, `trips.provider_order_id` → recovery
order) **contradicts the authoritative recovery SSOT** and was not applied:

- `_shared/paymentSessionsRecoveryCompletionSSOT.ts` → `planRecoveryCaptureCompletion` returns
  `preserve_original_provider_order_id: true` and its `trip_patch` explicitly omits `provider_order_id`
  (“Never overwrite trip.provider_order_id with the recovery order id”); `revolut-webhook` applies that plan.
- MK-260805-008 is already in the canonical post-SSOT state: `payment_status = captured`,
  `capture_amount_pence = 793`, `payment_coverage_status = captured`, parent session metadata
  `recovery_completed_at = 2026-08-05T17:59:58Z`, recovery session `d6030086…` `RECOVERY_COMPLETED` 793 /
  order `6a7375ac…`. Exactly one TRIP_EARNING_NET 674 + PLATFORM_COMMISSION 119 — no duplicate capture,
  wallet credit or settlement. Invoice state resolver (`collectCaptureFacts`) reads all sessions by `trip_id`,
  so the capture is attributed correctly without a pointer change.
- MK-260716-005 is the pre-SSOT representation (trip points at recovery session `7ff5ac0b…`, order `6a58fd16…`,
  captured 480; one TRIP_EARNING_NET 408 + PLATFORM_COMMISSION 72). Amounts and ownership are consistent;
  **no local-state reconciliation required**. Rewriting it to the newer shape would be a manual fabrication
  of state, which the directive forbids.

Both trips: nothing changed.

## 4. Observations (not actioned — frozen architecture)

- `resolveCustomerPayablePenceForAudit` (extraPaymentRecoverySSOT) returns 1787 for MK-260716-016
  (`final_fare_pence` 1388 already includes the 399 waiting charge; the discount branch adds waiting again
  because `discount_pence = 32`). Reconciliation documents and this write-off use 1388. Candidate defect for
  trips with both a discount and a waiting charge; no live trip currently affected was identified in this work.
- 82 of 208 completed trips reference `passenger_id` values with no `customers` row (deleted pre-launch
  identities). Any future receivable-based treatment of such trips will hit the same FK limitation.

## 5. Aggregate reporting limitation (accepted 2026-12-07 10:53; no reporting architecture change)

The six write-offs exist only as `admin_payment_audit` rows (`action = 'finance_note'`,
`metadata.kind = 'HISTORICAL_UNCOLLECTED_WRITE_OFF'`). They are visible per trip (Admin `PaymentControlsCard` audit
history) and queryable (`select trip_id, (metadata->>'written_off_pence')::int from admin_payment_audit where
metadata->>'kind' = 'HISTORICAL_UNCOLLECTED_WRITE_OFF'`). The aggregate finance views
(`financeSettlementSummary`, `admin-finance-reconciliation`, `finance-backend-audit-v1`) do **not** read
`admin_payment_audit`; the six trips therefore still appear there as *uncollected customer payable* (4 799p in total,
1 388p for MK-260716-016 once PR #152 is deployed). They are never reported as collected, revenue is unaffected
(`admin-finance-summary` revenue = captured payments), and driver earnings remain legitimate. Anyone reconciling the
aggregate must subtract the write-off set using the query above until a read-only annotation is approved as a separate
change.
