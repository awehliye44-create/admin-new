# Lovable automatic Edge deployment — disablement impact analysis (2026‑12‑07)

Status: **ANALYSIS ONLY — no Lovable / Supabase integration setting has been changed.**
Directive §3 (08:16 UTC): "Before changing Lovable integration settings, establish whether disabling
automatic Edge deployment affects website publication, Admin functionality, database migrations or
other legitimate workflows. Do not disconnect the entire integration unnecessarily. Report the exact
configuration change and impact before applying it."

## 1. How the uncontrolled path actually behaves (evidence)

| Fact | Evidence |
| --- | --- |
| Lovable bot (`gpt-engineer-app[bot]`) commits straight to `main` | 606 bot commits since 2026‑09‑01; 0 PRs |
| Bot commit `08125c74` (06:47:06 UTC) touched **5** function directories | `git show --stat 08125c74` |
| Supabase then redeployed **314 / 335** functions in one 5‑min window starting 06:55 UTC (111 financial‑classified) | Management API `updated_at`; `ops_detect_edge_bulk_deploy()` → alert `edge_bulk_deploy:2026-12-07T06:55` (critical) |
| Operator (non‑Lovable) pushes to `main` trigger **no** redeploy | Pushes `d691e9b1`, `c763e910`, `3e730485`, `f3761230`, `0c3a373c`, `5b8d6fda` — function versions unchanged |
| Lovable bot has committed **0** files under `supabase/migrations/` since 2026‑09‑01 | `git log --author=gpt-engineer-app -- supabase/migrations` |
| 11 deployed functions have no `main` source | `scripts/edge-function-inventory.json` → `unmanaged_deployed` |

Conclusion: the automatic production deployment path is **the Lovable agent's own
`deploy_edge_functions` tool**, invoked during Lovable chat turns, and it redeploys the whole
`supabase/functions/**` tree (not only changed slugs). GitHub → Lovable sync of externally authored
code does **not** deploy (confirmed by Lovable docs/community and by our own pushes). Lovable docs
(docs.lovable.dev/integrations/supabase) state there is **no** per‑capability toggle: the only
documented control is *More → Supabase → Disconnect*, which "stops Lovable from deploying edge
functions and reading your database schema, but does not change your code and does not delete
anything in your Supabase project."

## 2. Impact of disconnecting the Supabase integration in Lovable

| Workflow | Depends on Lovable↔Supabase connection? | Impact |
| --- | --- | --- |
| **Production website publication** (`https://adminonecab.net`) | **No.** Published by GitHub Actions `Deploy Admin Panel` (push to `main` → GitHub Pages, build_type=workflow, CNAME `adminonecab.net`). `VITE_SUPABASE_URL` / publishable key / project id are set in the workflow env. | None |
| Lovable preview (`*.lovable.app`) | No — static Vite build; Supabase client is configured from the repo. | None (preview still talks to production Supabase as today) |
| **Admin functionality at runtime** | No — browser uses anon key + already‑deployed Edge functions; RLS/RPC unchanged. | None |
| **Database migrations** | No — Lovable has authored no migration files; all migrations are applied by the operator via the guarded per‑file apply (`scripts/build-guarded-migration-apply.py` + `supabase db query`). | None. Side effect (desired under the financial freeze): Lovable can no longer execute ad‑hoc SQL against production. |
| Edge secrets management | Partially — Lovable can write Edge secrets through the integration. | Operator sets secrets via Supabase Dashboard / CLI (already the practice; no Lovable‑only secret exists). |
| Lovable agent code quality for DB work | Yes — it loses live schema reading and Edge log reading. | Mitigation: `src/integrations/supabase/types.ts` stays in repo; operator pastes relevant logs into chat when needed. |
| GitHub two‑way sync | **Independent** (separate GitHub integration). | Unchanged — Lovable keeps editing code in the repo. |
| Edge function deployment | Yes — this is the path being removed. | Deploys only through `scripts/publish-edge-functions.sh` (lock, log, gates). |

No legitimate production workflow depends on the Lovable↔Supabase connection. Disconnecting it is
therefore **not** "disconnecting the entire integration" in the sense the directive warns about:
the GitHub integration (development path) stays, only the Supabase backend hook is removed.

## 3. Exact proposed configuration change (not yet applied — requires the account owner)

1. Lovable editor → **More → Supabase → Disconnect** → confirm. (Equivalent Supabase‑side control:
   Supabase Dashboard → Organization → *Integrations / Authorized OAuth apps* → revoke **Lovable**.
   Either one removes the deploy capability; doing both is defensive.)
2. Lovable → Settings → **GitHub**: keep connected. Preferred (if available on the plan): switch the
   Lovable working branch away from `main` (Lovable "branch switching") to `lovable/dev` so that all
   Lovable edits reach `main` through a reviewed PR with mandatory CI. If branch switching is not
   available, enable GitHub branch protection on `main` requiring the `CI` and `Deploy Admin Panel`
   checks and PR review for non‑admin pushers (the bot account is not an admin).
3. Add to Lovable project knowledge: "Never deploy Supabase edge functions or run SQL migrations.
   Production deployment is done only via scripts/publish-edge-functions.sh after review." (soft
   guard; the hard guard is step 1).

Rollback: *More → Supabase → Connect* to the same project restores the previous behaviour; nothing is
deleted by disconnecting.

## 4. Controls now in place (verified)

- `public.ops_edge_publish_lock` (singleton lease), `public.ops_edge_publish_log` (append‑only
  trigger), `public.ops_edge_function_inventory` (snapshots) — migration `20270310184000`.
- `ops_detect_edge_bulk_deploy()` registered in `ops_run_all_detections()` (`20270310185000`);
  flags ≥10 functions redeployed in one 5‑min bucket and financial version changes without a
  `deployed` publish‑log row. Verified against real data: 06:55 bulk → critical alert.
- `scripts/edge-inventory-snapshot.sh` (Management API → inventory table). Two snapshots loaded:
  `baseline_2026-12-07_0710` (335) and `manual_verify` 08:36 UTC (335).
- `scripts/publish-edge-functions.sh` — the single authoritative publisher; gates: clean tree,
  `HEAD == origin/main`, authorised inventory, CI `success` for the SHA (override recorded),
  financial‑freeze approval, exclusive lock, pre/post snapshots, version/`verify_jwt` verification,
  DB + git JSONL log with git SHA, function tree SHA, `_shared` tree SHA, `ezbr_sha256`.
- `scripts/edge-function-inventory.json` — 325 authorised slugs (= `supabase/functions/*` on
  `main`) + 11 `unmanaged_deployed` with findings and recommended actions.
- Lock test: `supabase/tests/_shared/edgePublishControlLock.test.ts` (5 tests).

## 5. The 11 unmanaged deployments (summary — nothing deleted)

| Slug | Finding | Recommended action (needs owner approval) |
| --- | --- | --- |
| app-support-chat (v18) | Consumed by Driver + Customer live chat; deployed artifact newer than any git copy | Import deployed artifact to `main` via traceable commit |
| app-support-notify (v18) | Identical to `origin/wip/admin-new-checkout-20261003` | Import from that branch |
| password-recovery-link (v15) | Only on unmerged `fix/password-reset-email-https-bridge` | Merge or retire (auth, non‑financial) |
| driver-passenger-fare-records (v16) | Only on unmerged `feat/driver-portal-passenger-fare-adapter` (read‑only) | Merge or retire |
| diag (v203) | Deleted from `main` by bot `1d4dfc778` (2026‑09‑24) but still deployed; `verify_jwt=false`, service‑role data dump | **Retire** (delete deployment) after approval |
| wa-book-token (v84) | No git source; WhatsApp booking HMAC token | Owner confirm; import or retire |
| sw-tb-chunk-0/1/2 | No git source; opaque gzip+base64 payload carriers | Owner confirm; retire if unused |
| admin-cust-pay1-historical-reconcile (v2) | One‑shot owner‑approved reconcile, `verify_jwt=true` | Retire once confirmed complete |
| corporate-trip-invoice (v17) | No git source; corporate invoice PDF read delegate | Owner confirm corporate‑portal usage |

All 11 had **0 invocations** in the previous 24 h (`function_edge_logs`).
