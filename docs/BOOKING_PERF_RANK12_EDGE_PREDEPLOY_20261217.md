# Rank 1 + Rank 2 Edge pre-deploy checklist (2026-12-17)

## Rollback baselines (pre-deploy)

| Function | Version | Notes |
| --- | ---: | --- |
| `create-preauth-payment-intent` | **v571** | Last publish-log tip `7ad5dd26` (book_correlation_id) |
| `submit-revolut-google-pay` | **v235** | Unchanged since prior GPay pass-path work |
| `ingest-telemetry` | v665 | Not redeployed in this change |

Rollback: `scripts/publish-edge-functions.sh --rollback-to <pre_deploy_git_sha> --slugs …` after recording post-deploy SHA.

## Diff summary (local → deploy)

**Rank 1 — create-preauth + shared**

- Early `resolveRegionCurrency` + overlap gate (await still before provider order / `#89D`)
- Skip duplicate saved-card token lookup (`preloadedTokenRow`)
- Evaluate Pay response before first settle GET; ACS / AUTHORISED+order gates unchanged
- `deferHoldTelemetry` only on create-preauth authorised path — `patchPaymentSession` AUTHORISED stays awaited
- Order-link metadata re-stamps quote / receivable keys (correctness)

**Rank 2 — submit-revolut-google-pay**

- Auth ∥ body; session ∥ merchant ∥ token hash
- Soft-check retrieve overlaps binding/billing; acted on only after ownership + gates
- Success `GOOGLE_PAY_SUBMITTED` audit via `scheduleEdgeBackground`; token-hash marker **awaited**

## Safety confirmations

| Check | Verdict |
| --- | --- |
| Deferred telemetry cannot affect payment state | **PASS** — AUTHORISED `patchPaymentSession` completes before `scheduleEdgeBackground` |
| Early Pay evaluation still needs verified auth + coverage | **PASS** — payment authorised **and** order `isRevolutAuthorisedState` via retrieve; ACS → `requires_3ds` |
| Parallel ops cannot duplicate auth / widen pay race | **PASS** — soft-check read-only; pay still after ownership+binding+billing; marker after pay awaited |
| Backward compat with production Customer runtimes | **PASS** — response contract additive; no client OTA required for Edge opts |
| Lock tests | **26/26** passed (`savedCard` settle, `#89D`, phase-5, authorised invariant, GPay deploy/attempt) |

## Out of scope this deploy

- Customer OTA / Rank 2 D–E client warm (no production OTA)
- Inline submit authorisation (Rank 2 G)
- Apple Pay / new-card client optimisations
