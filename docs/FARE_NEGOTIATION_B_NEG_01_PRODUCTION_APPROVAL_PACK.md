# B-NEG-01 — Production approval pack (DEPLOY ON HOLD)

**Prepared:** 2026-12-13  
**Status:** CODE_READY · **No production migration / Edge / OTA executed**  
**Customer B2:** remain **10%** · Health V2 OFF · existing Customer release freeze preserved  
**Driver OTA:** **not required**

## Branches / commits

| Repo | Branch | Commit |
|---|---|---|
| `admin-new` | `fix/fare-negotiation-business-policy-ssot` | `9353763e` (+ approval lock tests on this prep) |
| `onecab-customer-native` | `fix/fare-negotiation-declined-countdown-presentation` | `dc266e0` (+ compat lock on this prep) |
| `onecab-driver-native` | — | no change |

## Exact deploy artefacts (when approved)

### 1. Database migration (first)

`supabase/migrations/20270313120000_fare_negotiation_binding_counter_rebroadcast_gross.sql`

- Patches `commit_negotiation_fare` so binding £Z rematch (`settle=false`) updates `gross_fare_pence` to Z.
- Patches `accept_ride_offer_core` defense-in-depth for `rebroadcast_counter_binding`.
- Preserves `assert_payment_gate`.

### 2. Edge Functions (after migration)

Deploy from `fix/fare-negotiation-business-policy-ssot` / `9353763e` (or successor after approval locks land):

| Function | Why |
|---|---|
| `customer-fare-decision` | DECLINE / timeout returns + stamps declined countdown view |
| `accept-trip` | Blocks mid-negotiation accepts (`BLOCKED_NEGOTIATION_USE_FARE_FINAL`) |
| Shared modules pulled by the above (and by `expire-offers` callers via grace helper): `_shared/customerNegotiationView.ts`, `_shared/customerNegotiationGrace.ts`, `_shared/stampCustomerNegotiationView.ts` | Declined-phase projection on every second-chance entry |

Also redeploy any Edge bundle that embeds those `_shared` modules and is already live as a separate function entrypoint if the host’s deploy tool does not auto-bundle on shared-only changes — in practice deploy:

- `customer-fare-decision`
- `accept-trip`
- `expire-offers` (picks up grace stamp via shared import)
- `driver-fare-final` (unchanged logic; optional if shared-only — not required for second-chance Accept £X which already works)

**Minimum required Edge set:** `customer-fare-decision`, `accept-trip`, `expire-offers`.

### 3. Compatible Customer OTA targets

Publish via `scripts/publish-production-ota.sh` from a production-compat tree that contains `dc266e0` (or cherry-pick onto the current production-compat baseline), with:

```bash
ENABLE_RESTORE_SOFT_SKIP_B2=1
B2_ROLLOUT_PERCENT=10          # keep B2 at 10%
# do NOT enable Health V2 unless separately approved
OTA_CRITICAL=1                # optional; cold-start-only activation still applies
```

**Runtime matrix** (from `scripts/publish-production-ota.sh`):

| Platform | Runtime |
|---|---|
| iOS | `1.0.8(35)`, `1.0.7(33)`, `1.0.7(32)`, `1.0.6(31)`, `1.0.6(24)` |
| Android | `1.0.9(67)`, `1.0.9(66)`, `1.0.9(65)`, `1.0.9(64)`, `1.0.9(63)`, `1.0.7(60)`, `1.0.6(46)` |

**No Driver OTA.**

## Rollback order (if needed after approve+deploy)

1. **Customer OTA** — republish previous production group IDs per runtime (or `eas update:rollback` to prior group). Instant UI rollback.
2. **Edge** — redeploy prior `customer-fare-decision` / `accept-trip` / `expire-offers` versions.
3. **SQL last** — only if Z>X gross patch misbehaves; restore prior `commit_negotiation_fare` + `accept_ride_offer_core` definitions (keep a pre-deploy `pg_get_functiondef` dump). Prefer Edge/OTA rollback first; SQL rollback is highest risk.

Independent **B2-only** rollback (unrelated to negotiation): bake `B2_ROLLOUT_PERCENT=0` or `ENABLE_RESTORE_SOFT_SKIP_B2=0` on next Customer OTA without touching negotiation code.

## Verification evidence (pre-deploy)

### 1) MK-261212-001 replay

| Check | Result |
|---|---|
| Historic X | **638p (£6.38)** |
| Historic Y | Faster **728p** (MK0006) |
| Customer declined-phase stamp (fixed) | `buildCustomerNegotiationView` → phase `declined_customer_awaiting_driver`, original 638, no chips, grace deadline set |
| Dispatch during protected window | `apply_customer_decline_grace`: `negotiating` + `paused` + `broadcast_enabled=false` |
| Premature rebroadcast blocked | `rebroadcastPolicy` includes declined phase; auto-dispatch respects pause |
| Expiry rematch | Historic gap **~33s** then **one** wave-2 at **638p** with `negotiationDisabled=true` (MK0007 accepted; MK0010 revoked) |
| Lock tests | `fareNegotiationMk261212001ApprovalLock.test.ts` |

### 2) Binding Z>X rematch → accept → settlement

| Check | Result |
|---|---|
| Resolver | `MAX(customer_counter_fare)` → `customer_counter_offer` / `counter_binding=true` |
| Gross on rematch | Migration sets `gross_fare_pence=Z` when `v_counter_binding` even if `settle=false` |
| Accept | `driver-fare-final` → `ensureNegotiationPayableAuthorised` then `accept_ride_offer`; core prefers `rebroadcast_counter_binding` |
| Payment gate | `assert_payment_gate` retained on accept |
| Earnings identity | Commission/net derived from **Z**, not X (lock documents 525p @ 15% → 79p / 446p net) |
| Lock tests | `fareNegotiationBindingCounterSettlementLock.test.ts` |
| Live trip with Z>X | **Still awaiting a genuine production trip after deploy** — no historic Z>X rematch row found in the last 48h |

### 3) Legacy `accept-trip`

| Status | `accept-trip` | Authorised second chance |
|---|---|---|
| `waiting_customer` | **409** `BLOCKED_NEGOTIATION_USE_FARE_FINAL` | N/A (Customer still deciding £Y) |
| `declined_customer_awaiting_driver` | **409** blocked | **Allowed** via `driver-fare-final` ACCEPT at `fareSource: original_fare` |
| `waiting_driver_final` | **409** blocked | Driver uses `driver-fare-final` for £Z |
| idle / no negotiation | unchanged | normal accept path |

### 4) Installed Customer bundles vs post-OTA

| Client | Backend `negotiation: null` (today’s prod) | Backend declined stamp (post Edge) |
|---|---|---|
| **Installed** `origin/master` / current production OTAs | **Searching for nearby drivers** (false rebroadcast look) | Body: **“Driver is deciding the original fare”** + original £X shown; **no** countdown badge; title still “Driver offer” |
| **Rollback** to embedded / prior OTA (same master lineage) | Searching | Same as installed master (safe — does not re-break Searching if stamp present) |
| **Post-OTA** `dc266e0` | Searching only if stamp missing | **“Original fare”** title + **“Driver is deciding…”** + **passive countdown** + complete-view skip |

Lock: `fareNegotiationInstalledBundleCompatLock.test.ts`

## Suggested approve sequence (still requires explicit go)

1. Merge admin-new fix branch → apply migration → deploy minimum Edge set.  
2. Smoke one staged decline on a non-production or carefully observed MK trip: confirm Customer countdown + paused dispatch.  
3. Publish Customer OTA (B2=10%) across the matrix.  
4. Observe one genuine Z>X rematch before declaring settlement PASS.

**Deployment remains ON HOLD until separately approved.**
