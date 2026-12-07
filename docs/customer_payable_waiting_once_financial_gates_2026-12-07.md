# PR #152 — waiting charge counted once: final financial safety gates (2026-12-07)

Branch `fix/customer-payable-waiting-once` @ `c75e6a76` (rebased on `main` `6077e62a`). Diff: 1 function
(`resolveCustomerPayablePenceForAudit`, 10 lines), 1 new lock test file (11 tests), 2 CI list lines.
Status: **gates passed locally; CI pending; NOT merged; NOT deployed.** Impact report:
`docs/customer_payable_waiting_double_count_impact_2026-12-07.md`.

## 1. Gate results

| Gate | Method | Result |
|---|---|---|
| Discount + waiting across fare representations | lock tests: current shape (ff = fcf + waiting), Aug-2026 gross-in-ff shape, legacy ff == fcf + separate waiting, modification folded, NULL-fare legacy | 11/11 pass; `extraPaymentRecoverySSOT.test.ts` 4/4 pass |
| Waiting counted exactly once | production replay (`/tmp/deploy/payable_audit_*.ts`, 791 trips, 1 582 evaluations with/without capture) | completed-trip mismatches **10 → 2** (main → fix); the 2 remaining are the legacy NULL rows below |
| Tips / airport / modifications / refunds once | tip: 9/9 capture = ff + tip (tip added after resolver, `resolveFinalFarePence` zeroes tip then caller adds once); airport/extras/voucher/wallet never non-zero on completed trips; modifications are folded into ff (test `631`); refunds via `payment_sessions.refunded_amount_pence` are outside the resolver (test: refund-reconciled over-capture still FULLY_PAID) | pass |
| All 7 affected trips | MK-260708-008 698, -716-012 512, -716-016 1388, -716-017 1055, -719-006 527, -808-053 457, -815-028 800 | fixed resolver equals expected for all 7 (golden-set test) |
| All 207 audited completed trips | replay | 205 exact; 2 legacy NULL-fare rows (see §2) |
| Invoice eligibility / totals | `resolveFinalFarePence` → fix only lowers payable where waiting was double-added; classification for collected trips becomes FULLY_PAID instead of PARTIALLY_PAID (tests) | pass |
| Admin financial reporting | `financeSettlementSummary` (`admin-finance-settlement-summary`, `admin-get-trips-capture-ssot`, `finance-backend-audit-v1`, `admin-finance-reconciliation`) and `admin-get-trip-payment-state` read the same resolver; `admin-finance-summary` revenue = `payments.captured_amount_pence` (untouched) | customer-payable figure for the 7 trips drops to the true value; e.g. MK-260716-016 uncollected 1787 → 1388 (matches the write-off record) |
| Recovery payment calculations | `admin-request-extra-payment` uses `resolveExtraPaymentChargePence` (settlement − captured / stored outstanding) — does **not** call the changed function | unchanged |
| Capture / driver earnings / commission / wallet / settlement | no call sites in capture, completion, earnings, wallet, payout or settlement code (`rg resolveCustomerPayablePenceForAudit` → 4 read-side files only) | unchanged |
| Cannot introduce new incorrect outstanding | the new condition can only *remove* the waiting addition; it re-adds waiting solely when `final_customer_fare > 0 && final_fare < final_customer_fare + waiting − tolerance` (legacy rows where ff provably excludes waiting). In production this never holds for the current or Aug-2026 shapes (14/14 waiting trips have ff = fcf + waiting). Payable never falls below `final_customer_fare_pence + waiting + tip` | pass |

## 2. The two legacy NULL-fare rows — not defects introduced or fixable here

MK-260804-002 and MK-260804-007 (both 2026-08-04): `final_fare_pence` NULL, `gross_fare_pence` NULL,
`final_customer_fare_pence` 840, `payment_status` captured, payment session `captured` with `estimated_total_pence` 840
but **no `payments` row and no provider order id**, `completed_at` NULL, no invoice generated. The resolver returns 0 for
them before and after the fix; every consumer already falls back to `final_customer_fare_pence` (840) for display, so
no figure changes. They are genuine historical data-quality rows (incomplete completion write in early August) and are
**outside this correction's scope**; they are recorded here for the historical-reconciliation backlog. No mutation
proposed.

## 3. Issued invoices / receipts containing incorrect amounts

None. All six invoices for the affected trips (INV-260708-004, INV-260806-016, INV-260806-019, INV-260806-020,
INV-260806-035, INV-260808-010, INV-260815-006) were generated 2026-07-08 → 2026-08-15, **before** the resolver was
wired into the invoice path (`25508464`, 2026-12-07 07:00 UTC); `invoice_regenerated_at` is NULL for all;
`invoice_total_paid_pence` equals the true capture for each; none carries a payment-block state or an outstanding
balance from this defect. The sweep (`sweep-pending-trip-invoices`) has not re-classified any of them.

Remediation plan therefore reduces to: deploy the fix before any *new* promo + waiting trip completes (otherwise its
invoice would be issued as "partially paid" with a phantom outstanding). No historical regeneration, no emails, no
financial transactions.

Observation (outside scope, no action): MK-260815-028 stores `invoice_total_paid_pence` 1600 against a single 800p
capture — a stored-field anomaly from the August lifecycle; classification is FULLY_PAID and the customer was charged
once.

## 4. Proposed merge and controlled deployment scope (for final approval)

1. Merge PR #152 into `main` after CI success (squash or merge commit — no code difference).
2. Publish via `scripts/publish-edge-functions.sh` with `--slugs <list> --reason "PR #152 waiting-once payable" --approve-financial "<your approval text>"`
   (all 9 slugs match the publisher's financial pattern) for the **9 functions whose bundle contains the changed module**
   (transitive import closure of `_shared/extraPaymentRecoverySSOT.ts`):
   - behaviour changes: `customer-trip-invoice`, `send-trip-receipt`, `trip-invoice-process`,
     `admin-get-trip-payment-state`, `admin-finance-settlement-summary`, `admin-get-trips-capture-ssot`,
     `finance-backend-audit-v1`, `admin-finance-reconciliation`
   - bundle changes only (uses the unchanged `resolveExtraPaymentChargePence`): `admin-request-extra-payment` —
     included so the deployed artifact equals `main`; may be excluded if you prefer the minimum.
   `sweep-pending-trip-invoices` is **not** in scope (it invokes `trip-invoice-process` over HTTP).
3. Post-publish verification (read-only): `admin-get-trip-payment-state` for MK-260716-016 returns payable 1388;
   `finance-backend-audit-v1` customer-payable for the 7 trips equals captured (0 for the written-off one);
   inventory snapshot shows exactly the published slugs moved one version.
4. Rollback: `scripts/publish-edge-functions.sh --slugs <same 9> --rollback-to 6077e62a --reason "rollback PR #152" --approve-financial "<text>"`.
