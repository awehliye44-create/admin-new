# Rank 1 + Rank 2 Edge after-measure (2026-12-17)

## Deployed

| Function | Before | After | Source |
| --- | ---: | ---: | --- |
| `create-preauth-payment-intent` | v571 | **v573** | Rank1 `19a11f715` → hotfix `86267368a` (opaqueQuote hoist) |
| `submit-revolut-google-pay` | v235 | **v236** | Rank2 from same tree |
| Customer OTA / native | — | **none** | Edge-only |

Rollback: `create-preauth` v571 / `submit-revolut-google-pay` v235 via `--rollback-to 7ad5dd26` (or inventory versions).

## Incident (Rank 1 regress → hotfix)

First production Book after v572 failed:

- `failure_reason=post_order_exception:opaqueQuote is not defined`
- Cause: Rank 1 order-link metadata re-stamp referenced `opaqueQuote` outside the order-create `try` (same class as historical `advanceWindowValidatedAt`)
- Fix PR #170 → deploy **v573**
- Failed session `93da5b10…`: cancelled before authorisation; no trip; no captured amount

## Before baseline (Preview tip, saved frictionless)

Corr `0ed03c39…` · Samsung Preview · Westcroft · ONECAB GO £5

| Metric | ms |
| --- | ---: |
| Book→Finding | **5465** |
| Edge total | **3344** |
| Revolut Pay+settle | **2492** |
| ONECAB Edge ex-Revolut | **~852** |
| Outside Edge handler | **2121** |

### Remaining 2121 ms outside create-preauth (before sample)

| Component | ms | Class |
| --- | ---: | --- |
| Client↔Edge network outside handler | **601** | Network |
| CTAP / trip finalize | **1232** | ONECAB |
| Trip→Broadcast paint | **137** | ONECAB client |
| Saved-card client prep | **25** | ONECAB client |
| Residual between stages | **126** | ONECAB client |

Do **not** modify trip-creation without new evidence. CTAP dominates post-auth.

## After samples (production package `com.onecab.customer.app`, post-v573)

Comparable: Priestley Drive → Work Barnsdale / Westcroft · ONECAB GO £5 · saved Visa

| Sample | corr | Book→Finding | Edge total | Revolut resp | outside | CTAP | bcast | Notes |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| After-1 | `8346dd8d…` | **7172** | **3438** | **2535** | 1344 | 1441 | 95 | First after hotfix; hold released after admin cancel |
| After-2 | `bb11c55e…` | **5132** | **3264** | **2426** | 306 | 1231 | 81 | Customer cancel; hold **released** 500p |

### Measured improvement (honest)

| Layer | Before | After-2 | Δ |
| --- | ---: | ---: | ---: |
| Book→Finding | 5465 | 5132 | **−333 ms** (noise-scale; need more samples) |
| Edge total | 3344 | 3264 | **−80 ms** |
| Revolut settle | 2492 | 2426 | **−66 ms** (provider variance) |
| ONECAB Edge ex-Revolut | ~852 | **838** | **~−14 ms** — **no material Rank1 win claimed** |
| CTAP | 1232 | 1231 | flat |

**Verdict:** After-2 is slightly faster end-to-end than the Preview before sample, but Edge ONECAB overhead is essentially unchanged. Revolut Pay+settle remains ~74% of Edge. Rank 1/2 code alone does **not** justify a performance win claim.

## Google Pay (production package)

- Package: `com.onecab.customer.app` (Preview not installed)
- Client markers `google_pay_submit_*` / full partition: **absent on this production tip** — use server Edge timings only
- Flow reached `google_pay_sheet_requested` after create-preauth ~1.2 s client wall; screen went black awaiting Wallet / **device PIN**
- **Blocked on owner PIN** — incomplete after-measure

## Apple Pay / new-card

- iPhone Mirroring: needs **lock iPhone** then Connect; Face ID for Apple Pay
- New-card: needs owner card entry
- **Held** pending interaction (and Apple Pay / new-card opts still deferred until measurements justify)

## Hold release checklist

| Session / trip | Hold |
| --- | --- |
| `93da5b10` (opaqueQuote fail) | cancelled before auth |
| `8346dd8d` / trip `217181d1` | **released** 500p |
| `bb11c55e` / trip `d23db6da` | **released** 500p |
| GPay in-flight | verify after cancel |

## PRs

- https://github.com/awehliye44-create/admin-new/pull/167 Rank1+2
- https://github.com/awehliye44-create/admin-new/pull/170 opaqueQuote hotfix
- Publish-logs #168 #169 #171
