# Six historical uncollected trips — write-off mechanism for review (NOT executed)

Directive 2026-12-07 08:16 UTC §2. Nothing below has been applied. No customer charge, no
recovery order, no earnings reversal, no manual financial edit.

## 1. What exists today (verified in code + production schema)

| Mechanism | State | Fit |
| --- | --- | --- |
| `trips.financial_outcome` | text, values in use: `CANCELLED_NO_FEE` 330, `CANCELLED_WITH_FEE` 6, `NO_SHOW` 10, `ARRIVAL_CANCELLATION` 2, `LATE_PASSENGER_CANCELLATION` 2, `CERTIFICATION_NON_PAYABLE` 1. Terminal classification; consumed by driver entitlement (`frDriverExpectedEntitlementSSOT`), invoice sweep (excludes `CERTIFICATION_NON_PAYABLE`), finance summaries. **No write-off value exists.** | Right place for the trip-level classification. |
| `customer_receivables` | Debt ledger: `source_type ∈ {DECLINED_INCREMENTAL_AUTHORISATION, CAPTURE_SHORTFALL, MANUAL}`, `status ∈ {OPEN, RESERVED, SETTLED, WAIVED, MANUAL_REVIEW}`, CHECK `WAIVED ⇒ outstanding = 0 ∧ waived_at IS NOT NULL`, event table `customer_receivable_events`. Only 2 rows (36p, SETTLED). `OPEN` rows are recovered on the customer's **next booking** (`sumOpenReceivableOutstandingForCustomer` → reserve). Admin UI is read-only (`waive_forbidden: true`); **no writer for `WAIVED` exists.** | Right place to *record* the debt and its waiver — provided the row is created directly as `WAIVED`, never `OPEN` (an `OPEN` row would do exactly the "unexpected charge months later" you want to avoid). |
| "Waive extra amount" Admin action | Retired (toast: "Edit-fare workflow retired"). | Not usable. |
| `admin-driver-financial-repair` CERTIFICATION_NON_PAYABLE | Stamps explicit zero settlement for FR. | Wrong semantics (these drivers legitimately earned). |

Conclusion: a **new terminal outcome** plus a **pre-waived receivable** is the smallest
addition consistent with the existing model. No existing path does this, so it must be a
one-off, id-bounded, guarded migration (same procedure as 182000), not an Admin button.

## 2. Proposed mechanism (one transaction per trip, six trips, one migration)

For each trip `T` with uncollected payable `P` (from the reconciliation report):

| Trip | P (pence) | current `payment_status` | driver earnings posted |
| --- | --- | --- | --- |
| MK-260716-016 (`2c6b9382…`) | 1388 | recovery_required | no |
| MK-260719-009 (`1b400492…`) | 840 | released | no |
| MK-260805-002 (`4a071644…`) | 500 | canceled | 425 net / 75 commission |
| MK-260805-003 (`7f2afbb1…`) | 790 | canceled | no |
| MK-260805-005 (`da3eb70a…`) | 500 | canceled | yes |
| MK-260805-006 (`7763b642…`) | 781 | canceled | 664 net / 117 commission |

Writes (all guarded by in-transaction assertions on current values and live provider state
re-verified via `admin-get-trip-payment-state` immediately before apply):

1. `trips`
   - `financial_outcome = 'HISTORICAL_UNCOLLECTED_WRITE_OFF'` (new value; **not** added to
     `CANONICAL_TERMINAL_FINANCIAL_OUTCOMES`, so driver entitlement maths is untouched).
   - `payment_status` **unchanged** (remains `recovery_required` / `released` / `canceled` —
     accurate "unpaid"). `captured_amount_pence`, `final_fare_pence`, `gross_fare_pence`,
     `provider_order_id`, `payment_session_id` **unchanged**.
   - `invoice_payment_block_state = 'HISTORICAL_WRITE_OFF'`, `invoice_payment_block_next_check_at = NULL`
     (stops the bounded 24 h re-checks; no invoice is ever generated for an unpaid fare).
2. `customer_receivables` — one row per trip, created already closed:
   `source_type='MANUAL'`, `reason_code='HISTORICAL_UNCOLLECTED_FARE_WRITE_OFF'`,
   `original_amount_pence=P`, `outstanding_amount_pence=0`, `status='WAIVED'`,
   `waived_at=now()`, `source_trip_id=T`, `source_payment_session_id=<original hold>`,
   `metadata = {provider_order_id, provider_state:'CANCELLED', authorised_pence, decided_by:'<your admin user id>', directive:'2026-12-07 §2', report:'docs/payment_sessions_historical_reconciliation_2026-12-07.md'}`.
3. `customer_receivable_events` — `event_type='WAIVED'`, `amount_pence=P`, `actor_role='admin'`,
   `note` = decision text, same metadata.
4. `admin_audit_log` (or the audit table the repair functions use) — one `HISTORICAL_WRITE_OFF`
   event per trip with before/after JSON.

Supporting code (small, test-locked, deployed via the publisher once approved):

- `sweep-pending-trip-invoices`: also exclude `financial_outcome = 'HISTORICAL_UNCOLLECTED_WRITE_OFF'`
  (today only `CERTIFICATION_NON_PAYABLE`).
- `tripInvoicePaymentStateSSOT.resolveTripInvoicePaymentState`: classify the new outcome as
  `WRITTEN_OFF` (never `FULLY_PAID`); Admin trip payment panel shows "Written off (historical)".
- `admin-finance-settlement-summary` / reconciliation: report written-off receivables as a
  separate line (sum of `WAIVED` receivables with this reason code).

## 3. Accounting consequences

- Platform revenue: **−4 799p** never received; recognised as written-off customer receivable,
  visible in Customer Receivables (status WAIVED) rather than hidden.
- Driver earnings: the three posted ledgers (MK-260805-002 425p, -005 (as posted), -006 664p =
  **1 514p**) remain payable to drivers; platform absorbs them. No clawback.
- Commission entries already posted (75p, 117p, …) remain in the commission ledger as recorded;
  they were never funded by a capture — the written-off receivable is the offsetting record.
  Finance reconciliation will show capture shortfall = receivable write-off for these trips.
- Customers: no charge, no receivable reservation, no email. Invoices: none generated.
- VAT/receipts: no receipt or invoice is issued for an unpaid fare (payment gate preserved).

## 4. Two trips already collected via recovery orders — local-state reconciliation (separate)

| Trip | Finding | Proposed correction (evidence-gated, not applied) |
| --- | --- | --- |
| MK-260716-005 | Consistent: `trips.payment_session_id` → recovery session `7ff5ac0b…` (captured 480), `trips.provider_order_id` = recovery order `6a58fd16…` (COMPLETED). Original hold session `e19425a1…` released/CANCELLED. | **None needed.** |
| MK-260805-008 | Drift: `trips.payment_session_id` → original session `1bb4e0f7…` (cancelled) and `trips.provider_order_id` = `6a733ca4…` (CANCELLED), while the 793p capture lives on recovery session `d6030086…` (`RECOVERY_COMPLETED`, order `6a7375ac…` COMPLETED). | Guarded update: `trips.payment_session_id = 'd6030086…'`, `trips.provider_order_id = '6a7375ac…'`, asserting live provider order `6a7375ac…` is COMPLETED with 793 captured and that `trips.captured_amount_pence = 793`; audit row with before/after. No amounts change. |

## 5. Needs your approval before anything runs

1. The new outcome value name and the receivable reason code.
2. The decision text / admin identity to record on the six write-offs.
3. Execution order: deploy the two code exclusions first (sweep + resolver), then apply the
   id-bounded write-off migration, then the MK-260805-008 pointer correction.
