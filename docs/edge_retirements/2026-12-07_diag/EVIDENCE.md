# `diag` Edge function — retirement evidence (restricted)

Retired 2026-12-07 ≈10:33 UTC under directive 2026-12-07 10:23 §1 via `scripts/retire-edge-function.sh`
(publish-log rows id 3 dry_run, id 4 retired; inventory snapshots `3b5352f1…` pre → `5ce0dec4…` post).

## Deployed artifact

| Item | Value |
|---|---|
| function id | `8dec9e1b-668f-48a0-8417-78fe55d3c9c2` |
| version at retirement | 203 |
| provider `ezbr_sha256` (bundle) | `df570a15413f9e06b8d72cd928398c408262da2563ebe3c3e2b554431fd4cd29` |
| `verify_jwt` | **false** (no platform JWT check) |
| application auth in code | **none** — no header / caller check of any kind |
| entrypoint | `supabase/functions/diag/index.ts` (+ `_shared/security.ts`, `deno.json`) |
| exact source | `./source/` — manifest `source.sha256` (index.ts `a519796b…`, security.ts `7497671c…`) |
| provider created | 2026-07-20 15:40:18 UTC |
| provider last updated | 2026-09-16 22:38:49 UTC (v203) |
| git history | added `bd9a49256` 2026-08-14 (awehliye44-create); last change `6710ce06b` 2026-09-16 (gpt-engineer-app[bot]); **deleted** `1d4dfc778` 2026-09-24 (gpt-engineer-app[bot]) — deployment survived deletion for 74 days |
| versions | 203 deployments between 2026-07-20 and 2026-09-16 (Lovable whole-tree redeploys) |

## Exposed data categories (service-role, unauthenticated, any HTTP method)

Each request returned the 10 most recent rows of:

- `ride_offers`: id, trip_id, driver_id, status, expires_at, created_at
- `trips`: id, status, dispatch_status, driver_id, confirmed_driver_id, created_at
- `drivers` (first 10 rows): id, **user_id** (auth identity UUID), is_online, approval_status, driver_status

No names, phone numbers, emails, addresses, locations, payment or document data. The identifiers are internal
UUIDs (pseudonymous personal data for drivers; operational metadata for trips/offers). No write capability.

Pre-retirement probe (status/size only, body discarded): `GET → 200, 6630 bytes` — exposure was live until deletion.
Post-retirement: Management API `GET /functions/diag → 404`; endpoint `GET/POST/OPTIONS → 404`.

## Historical access evidence

- Supabase log retention on this project is **7 days** (windows > 7 d return no rows; `function_edge_logs` earliest
  row 2026-11-30 10:25 UTC).
- Window 2026-11-30 10:25 → 2026-12-07 10:30 UTC: **0 invocations** of `diag` from any client. The only invocations in
  the window are the two operator probes made by the retirement procedure (dry run + real run) at ≈10:31/10:33 UTC.
- The function wrote nothing to the database and produced no application-side audit trail; Postgres logs do not record
  service-role PostgREST reads per caller.
- **Limitation (explicit):** access between 2026-07-20 and 2026-11-30 **cannot be established or excluded** from any
  retained evidence. The endpoint URL was predictable (`/functions/v1/diag`) and required no credential.

## Incident / personal-data breach assessment

- Classification: security exposure (unauthenticated service-role read endpoint) with **no evidence of unauthorised
  access** and **no capability to confirm absence of access** before 2026-11-30.
- Data at risk: pseudonymous identifiers + operational status fields; low sensitivity, no special-category data, no
  direct identifiers, no financial data.
- UK GDPR Art. 33: notification to the ICO is required only where the breach is likely to result in a risk to
  individuals' rights and freedoms. On the data categories above, a *confirmed* access event would likely be
  assessable as low risk; however an access event is not confirmed. Recommendation: record in the internal
  incident/breach register as "exposure, access unknown (retention limit)", with the controller/DPO making the formal
  Art. 33 determination. Not a decision this report takes.
- Contributing cause: Lovable whole-tree redeploys published a debugging function to production 203 times and the
  deletion from git never propagated to the provider. Preventive controls now in place: controlled publisher
  (authorised inventory only), `ops_detect_edge_bulk_deploy`, retirement procedure, publisher refuses `retired` slugs,
  lock test requires retired slugs to have no source directory.

## Dependency check (none affected)

No reference in `admin-new/src`, `admin-new/supabase`, Driver or Customer apps, `cron.job`, DB routines, triggers or
webhooks (`supabase_functions.hooks` absent; no `http_request` triggers). 0 invocations in the retained log window.
