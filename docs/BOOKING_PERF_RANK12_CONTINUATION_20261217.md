# Rank 1/2 continuation — stability, wallets, investigation (2026-12-17)

## 1. Pending Google Pay session (prior)

| Field | Value |
| --- | --- |
| Session | `9ed4b451…` / CAI `3d47d9f6…` |
| Final status | **cancelled** |
| Provider | CANCELLED (webhook `ORDER_CANCELLED`) |
| Authorised | no |
| Hold | **released** 500p @ 21:27:02Z |
| Class | `without_authorisation` |

UI showed “Payment cancelled / Google Pay was cancelled before the payment was completed.” Safe terminal state.

## 2. opaqueQuote permanent lock

- Test: `supabase/tests/_shared/opaqueQuoteOrderLinkScopeLock.test.ts` (5 cases, all pass)
- PR: https://github.com/awehliye44-create/admin-new/pull/173 (test-only, **no deploy**)
- Mirrors `advanceWindowPreauthScopeLock.test.ts`

### Why the prior 26 locks missed this

Those locks assert **payment semantics** (settle gates, Pay-response-first still requires AUTHORISED+coverage, #89D, GPay attempt markers, authorised invariants). They do **not** execute `createRevolutPreauthResponse` through order-create try → post-order `upsertPaymentSessionPending`, and they do not assert **Lexical scope** of `opaqueQuote` across that try/catch boundary.

The bug was a ReferenceError at runtime when evaluating `opaqueQuote?.id` **outside** the try where `let opaqueQuote` was declared — invisible to settle-path unit tests and string-presence checks that only confirm the identifier appears somewhere in the file.

## 3. Production booking health (post v573 / v236)

Since ~21:12Z (v573 live):

- No further `opaqueQuote is not defined` failures
- Test Books: saved-card + GPay succeeded (AUTHORISED → trip → cancel → hold released)
- Sessions in window: cancelled test traffic only in the immediate post-deploy hour (owner QA), not a broader outage signal

## 4. Google Pay measurements (production package, post Rank 2 v236)

Comparable: Priestley → Work Barnsdale · GO £5 · PIN each time

| Sample | corr | Book→Finding | Customer PIN (`ext_ui`) | ONECAB (`onecab_processing`) | `google_pay_submit_ms` | confirm | CTAP | create-preauth edge | bcast |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| G1 | `1179102a…` | 33415 | 27796 | 5619 | 2225 | 1528 | 460 | 796 | 85 |
| G2 | `8d4c0168…` | 30519 | 26544 | 3975 | 1246 | 1260 | 300 | 709 | 89 |
| G3 | `21f837e7…` | 16019 | 12298 | 3721 | 1263 | 910 | 443 | 671 | 77 |

| Metric (ONECAB-controlled) | vals | median (n=3) | min–max |
| --- | --- | ---: | ---: |
| `google_pay_submit_ms` | 2225, 1246, 1263 | **1263** | 1246–2225 |
| confirm | 1528, 1260, 910 | **1260** | 910–1528 |
| onecab_processing | 5619, 3975, 3721 | **3975** | 3721–5619 |
| CTAP | 460, 300, 443 | **443** | 300–460 |
| create-preauth edge | 796, 709, 671 | **709** | 671–796 |

**Rank 2 claim:** Submit isolation works on production tip (`google_pay_submit_ms` populated). Median submit **1263 ms** with high variance (one 2225 outlier). Confirm still ~1.3 s median after submit (candidate for later inline-auth Rank 2G — **not** approved). **Do not claim a proven win vs pre-Rank2** — prior matrix folded submit into `confirm_ms` (~1998) without a separate stamp.

All three GPay holds **released** after cancel.

## 5. CTAP read-only breakdown

See `BOOKING_PERF_CTAP_READONLY_BREAKDOWN_20261217.md`.

Summary: ~1230 ms client CTAP partition ≈ network RTT + parallel fan-out (idempotency + **verifyRevolutHold** + customer + SA) + insert + session mark. Verify always retrieves Revolut (gate). No CTAP code changes.

## 6. Revolut settle polling

8s max / 200ms poll; Rank1 Pay-response-first. Physical `edge_revolut_response_ms` still ~2.4–2.5s — provider-bound. No further Edge deploy without approval.

## 7. Still outstanding

- Google Pay sample ≥3 (quote flake blocked one attempt)
- Apple Pay (iPhone Mirroring needs lock → Connect → Face ID)
- New-card (card entry)
- Saved-card multi-sample median table (have before + after-1/2 from earlier)

## Restrictions observed

No further production Edge deploy. No Customer OTA / native build.
