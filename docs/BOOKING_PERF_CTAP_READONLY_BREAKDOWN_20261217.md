# CTAP read-only stage breakdown (2026-12-17)

**Constraint:** No CTAP behaviour changes. Inventory only — for Rank 1 follow-on investigation.

Client partition `latency_partition_onecab_ctap_ms` (~1230 ms on saved frictionless samples) is wall time from CTAP invoke → trip adopt on device. Server stages below are what that RTT covers.

## Instrumented Edge stage marks (`serveWithEdgeTiming`)

| Mark | Meaning |
| --- | --- |
| `edge_receive` | Handler entry |
| `auth_end` | JWT / internal finalize auth complete |
| `payment_verify_end` | `verifyRevolutHoldForTripCreateFast` succeeded (AUTHORISED) |
| `trip_insert_end` | `trips` insert (or idempotent short-circuit path finished insert step) |
| `session_mark_end` | Session / post-insert session linkage |
| `response_ready` | Response about to return |

## Parallel fan-out after CTAP start (same `Promise.allSettled`)

These run **concurrently** after auth + eligibility (not sequential):

1. Idempotent trip lookup by `client_action_id`
2. Idempotent trip lookup by `provider_order_id` (when payment present)
3. **`verifyRevolutHoldForTripCreateFast`** (payment gate — must stay)
4. Customer row load
5. `find_service_area_by_location` RPC
6. Payment session load (also preloaded into verify)

Wall time of this fan-out ≈ max(verify, lookups, customer, SA) — typically dominated by **verify** when it retrieves Revolut.

## Payment verify (`bookingPaymentVerifyFast.ts`) — gate, not optional

- Uses preloaded session when present
- Short poll via `verifyRevolutOrderConfirmedForBooking` then longer poll if needed
- CTAP **rejects** without AUTHORISED (`PAYMENT_NOT_CONFIRMED`)

Avoidable waiting here only if create-preauth already left session+order AUTHORISED and verify can short-circuit on session without extra Revolut RTT — **do not weaken** the live retrieve when session is thin.

## After verify (mostly sequential / local DB)

- `markPaymentSessionAuthorised` (skipped if session already authorised)
- `persistCaptureDeadlineFromOrder`
- Ownership / metadata binding checks
- Fare / surge / schedule overlap / snapshot validation
- `trips.insert` (+ payable snapshot, post-commit dispatch hooks)
- Response build + waterfall report

## Client-side around CTAP (~1230 ms total partition)

Not all of the 1230 ms is Edge CPU:

| Likely component | Notes |
| --- | --- |
| Network RTT to CTAP | Same class as create-preauth `outside_handler` (~300–1300 ms observed) |
| Edge verify + insert | Above |
| CAI / adopt race | Client may race CAI with CTAP; partition includes adopt |
| Response parse + `setActiveTrip` | Before Finding navigation |

## Hypotheses for later (no code yet)

1. **Saved-card:** if create-preauth already AUTHORISED, CTAP verify may still do a Revolut retrieve — measure `payment_verify` vs skip-when-session-authorised (gate-preserving).
2. **Network:** CTAP cold TLS vs warm connection after create-preauth — keep-alive / connection reuse.
3. **Do not** remove parallel fan-out items or payment verify without per-stage Edge timings in production.

## Revolut settle polling (create-preauth, Rank 1 context)

`resolveSavedCardPaymentOutcome` / settle loop:

- Max wait `SAVED_CARD_PREAUTH_SETTLE_MAX_MS` = **8000**
- Poll interval `SAVED_CARD_PREAUTH_SETTLE_POLL_MS` = **200**
- Rank 1: evaluate Pay POST body first (`from_pay_response` on iteration 1) before first GET
- Still requires payment **and** order AUTHORISED; ACS → `requires_3ds`

Physical samples: `edge_revolut_response_ms` ≈ **2426–2535** — dominated by Revolut Pay+settle, not ONECAB overlap. Further ONECAB shaving inside Edge without Revolut change is sub-100 ms on current evidence.
