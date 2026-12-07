# Edge deployment control — Lovable bulk deploy investigation and proposed architecture

Status: **proposal — nothing changed**. Lovable is not disabled, no deployment setting
was altered, no security correction was rolled back (directive 07:32 UTC §3).

## 1. What happened (evidence)

| Item | Finding |
| --- | --- |
| Trigger | Lovable's Supabase integration, reacting to the bot commit `08125c74` landing on `main` (06:47:06 UTC). Not GitHub Actions: `.github/workflows/ci.yml` and `deploy-github-pages.yml` have no `supabase functions deploy` step. |
| Bulk window | 314 of 335 deployed functions updated 06:55:35 UTC (≈8.5 min after the commit). |
| Does every `main` push bulk-deploy? | **No.** Pushes `bbee7aca`-chain at 06:51 / 07:02 / 07:06 and `d691e9b1` at 07:5x produced no redeploys (Management API snapshot 08:00: 0 version changes since 07:06:13). Only Lovable-authored commits trigger Lovable's deploy. |
| Source / artifact provenance | Downloaded artifacts (`supabase functions download`) byte-match the git tree at `08125c74` for the sampled functions incl. `_shared`. |
| Financial functions redeployed | yes — 100 payment-related slugs incl. `capture-trip-payment` (v601), `revolut-webhook`, `admin-refund-trip-payment` (v328). Content identical to git; no behavioural diff beyond the bot's commit. |
| `verify_jwt` / permissions | unchanged (false on 333; true only `admin-cust-pay1-historical-reconcile`, `send-customer-notification`). |
| Overwrite of verified targeted deploys | no downgrade: my targeted deploys (trip-invoice-process 347, sweep 134, customer-trip-invoice ≥161, send-trip-receipt) stayed at or above the verified version with identical content. |
| Git ↔ deployed drift | 11 deployed slugs have no source in git (pre-existing); `send-document-notification` deleted from git by the bot and no longer deployed — no consumers found. |
| Bypass of deployment lock / financial freeze | **yes, structurally.** Lovable deploys everything in `supabase/functions` on its own commits without the per-function publish procedure, without a git-SHA ↔ artifact record, and regardless of the financial freeze. |
| Compatibility of the bot's security changes | one client defect: `complete-driver-signup` now returns a new 409 duplicate-identity text; Driver `isDuplicateIdentityMessage` regex (`completeDriverSignup.ts`) does not match it, so when the resume sign-in also fails the driver is not routed to Sign In. Low frequency (needs duplicate identity **and** resume failure). `send-password-reset-otp` now generic-accepts unknown accounts; no client code depended on the removed error codes. |

## 2. Target architecture (one authoritative publication mechanism)

1. **Single publisher.** All Edge publication goes through one script in this repo
   (`scripts/publish-edge-functions.sh`, to be written) that:
   - refuses to run on a dirty tree or when `HEAD` ≠ `origin/main`;
   - takes an explicit slug list (no implicit "all");
   - records `git SHA`, slug, resulting `version`, `ezbr_sha256`, `verify_jwt` and
     operator into `docs/edge_publish_log/` (committed) and an `ops_edge_publish_log`
     table (append-only, service-role write only).
2. **Financial freeze guard.** The publisher reads a `FINANCIAL_FROZEN_SLUGS` list
   (capture / refund / webhook / payout / wallet / invoice families). Publishing one
   of them requires `--approve-financial "<ticket>"`; otherwise exit non-zero.
3. **Drift detection, not prevention by hiding.** Ops detection
   `ops_detect_edge_bulk_deploy` (new key in `ops_run_all_detections`): Management
   API inventory snapshot each 15 min into `ops_edge_function_inventory`; alert when
   more than N (=10) functions change `version` inside 5 minutes, or when a financial
   slug changes without a matching row in `ops_edge_publish_log`.
4. **Lovable path.** Two acceptable options, both need approval:
   - (a) Lovable writes to a branch (`lovable/*`) and opens a PR; `main` stays
     human-merged, so its deploy hook never sees `main` directly.
   - (b) Keep Lovable on `main` but disable its Supabase auto-deploy in the Lovable
     project settings; functions then publish only via the script.
   Until one is chosen, every Lovable commit must be followed by an inventory diff
   (`/tmp/deploy/functions_now*.json` procedure) and a targeted re-publish of any
   verified function whose content is not identical.
5. **Git = source of truth.** Remove or re-add the 11 deployed-but-untracked slugs in a
   traceable commit (needs approval; list to be produced from the inventory diff).
6. **Driver compatibility fix.** Extend `isDuplicateIdentityMessage` to the new 409
   wording (test-locked). This is a JS-only Driver change requiring an OTA publish —
   blocked until approved.

## 3. Not done (needs your decision)

- Choice between 2.4(a) and 2.4(b).
- Approval to add the publisher script, the publish-log table and the new ops
  detection (schema change → guarded migration).
- Approval for the Driver regex correction + OTA.
