# Production Edge deployment control model (2026-12-07)

Directive 2026-12-07 10:23 §6. Goal: `scripts/publish-edge-functions.sh` is the sole authorised production
publication mechanism; emergency recovery stays possible; nothing unrelated is revoked.

## 1. Enforced (platform) permissions vs convention-based controls

| Layer | Who can deploy / delete a function | Enforced by | Status |
|---|---|---|---|
| Supabase Dashboard (Functions editor, "Deploy") | any org member with role Owner / Administrator / Developer | Supabase org RBAC | **open** — depends on org membership |
| Supabase CLI / Management API (`supabase functions deploy`, `POST /v1/projects/{ref}/functions`) | any personal access token of such a member | Supabase org RBAC + token possession | **open** — this is the path the publisher itself uses |
| Lovable (OAuth integration) | Lovable's agent on every chat turn (`deploy_edge_functions`, whole `supabase/functions` tree) | OAuth grant to the Supabase org | **to be removed** by owner (More → Supabase → Disconnect) |
| Other repos' sessions (onecab-central-hub, onecab-premium-build) deploying into project `thazislrdkjpvvghtvzo` | same as CLI | token possession | **open** — `corporate-trip-invoice` v17 was deployed 2026-12-02 06:10 from outside admin-new |
| GitHub Actions | none — `ci.yml` / `deploy-github-pages.yml` have no `SUPABASE_ACCESS_TOKEN` and no `functions deploy` | n/a | closed |
| DB-side (`pg_net`, cron, triggers) | none can deploy | n/a | closed |

| Convention control (admin-new) | What it does | Enforcement strength |
|---|---|---|
| `scripts/publish-edge-functions.sh` | clean tree, `HEAD == origin/main`, authorised inventory, CI success (or recorded override), financial approval, singleton lease, pre/post snapshots, append-only `ops_edge_publish_log`, refuses `retired` slugs | **detective + procedural** — nothing stops a raw `supabase functions deploy` |
| `scripts/edge-function-inventory.json` | `authorised` (= main dirs) / `unmanaged_deployed` / `imported_from_deployment` / `retired`; lock test `edgePublishControlLock.test.ts` | procedural, CI-tested |
| `scripts/retire-edge-function.sh` | evidence capture → delete → verify 404 → log → inventory | procedural |
| `ops_detect_edge_bulk_deploy()` (scheduled via `ops_run_all_detections`) | ≥10 functions changed in one 5-min bucket within 24 h; financial slug version change without a `deployed` log row | **detective** (alerts after the fact) |
| `ops_edge_function_inventory` snapshots | provider truth at each publish / retire / manual verify | detective |

Honest statement: the Supabase platform has no "only this token may deploy" setting. Prevention is achieved only by
**membership and token hygiene**; everything in admin-new is detection and procedure.

## 2. Preventing unauthorised Dashboard / CLI deployments without blocking emergency recovery

Owner actions (Supabase org `orxvpnxykgxwcjbsjkxa` → Team / Access control):

1. **Least privilege**: every human who does not publish gets role **Read-only** (can view logs, tables, functions; cannot
   deploy). Only the publishing identity keeps **Developer** (or Owner). Do not remove the Owner.
2. **Enforce MFA at organisation level** (Organisation settings → Security → "Require MFA"). Applies to Dashboard and to
   issuing new access tokens.
3. **Access tokens**: list Account → Access Tokens; revoke tokens that are not (a) the publisher operator's token or
   (b) the sealed break-glass token below. Do **not** revoke: Edge function secrets (`REVOLUT_*`, `RESEND_*`, `TWILIO_*`,
   `WHATSAPP_*`, `LOVABLE_API_KEY` used by runtime functions), CI secrets (none deploy), database roles.
4. **OAuth apps**: after disconnecting in Lovable, Organisation → Integrations / Authorized apps → remove Lovable if it
   is still listed, so a collaborator cannot silently reconnect.
5. **Other repos**: onecab-central-hub and onecab-premium-build sessions must not run `supabase functions deploy`
   against this project; functions they need live in admin-new `main` and ship through the publisher (now true for
   `corporate-trip-invoice`, `driver-passenger-fare-records`, `app-support-chat`).

## 3. Break-glass (emergency) deployment — allowed, but auditable

Use only when the publisher cannot run (GitHub down, CI broken with a production incident, laptop unavailable).

1. Identity: Owner account with MFA, or a dedicated **break-glass access token** created in advance, stored offline
   (password manager vault, not in any repo or CI), never used for routine work.
2. Before deploying: `scripts/edge-inventory-snapshot.sh --source break_glass_pre` (if any machine with the CLI is
   available) — otherwise note the time.
3. Deploy the minimum slug set from a known git SHA (`supabase functions deploy <slug> --project-ref thazislrdkjpvvghtvzo`).
4. Within 24 h, **regularise**: run `scripts/publish-edge-functions.sh --slugs <same> --reason "regularise break-glass <time>" --ci-override "<incident ref>"`
   from the committed SHA (so the log carries pre/post versions, tree SHAs and the override), or append a manual row to
   `ops_edge_publish_log` with `outcome='deployed'`, `detail.break_glass=true`. `ops_detect_edge_bulk_deploy()` will
   otherwise raise `edge_unlogged_financial_deploy` for financial slugs — that alert is the control, not a nuisance.
5. Rotate the break-glass token after use.

## 4. Verification steps after the owner's Lovable disconnection and GitHub ruleset change

Run in order; each produces evidence for the report.

| # | Check | Command / place | Expected |
|---|---|---|---|
| 1 | Lovable no longer holds Supabase | Lovable project → More → Supabase | "Connect" state; no project selected |
| 2 | Org-side grant gone | Supabase Organisation → Integrations / Authorized apps | Lovable absent |
| 3 | Provider inventory unchanged by disconnection | `scripts/edge-inventory-snapshot.sh --source post_lovable_disconnect` then compare versions with the last `publisher_post` snapshot (SQL: join on slug, versions equal) | 0 version differences |
| 4 | No new Lovable deploys over 24 h | `SELECT public.ops_detect_edge_bulk_deploy();` next day | `edge_bulk_deploy` empty |
| 5 | Lovable still edits code via GitHub | make a trivial change in Lovable → appears as a commit on the Lovable branch / PR | commit visible in `gh pr list` / `git fetch` |
| 6 | Admin website publication | `gh run list --workflow "Deploy Admin Panel" --limit 1` → success; `curl -sI https://adminonecab.net` → 200 | unchanged (GitHub Pages, independent of Lovable) |
| 7 | Application runtime ↔ Supabase | sign in to Admin; open Finance summary (calls `admin-finance-summary`) and Trips | data loads; no auth / CORS errors |
| 8 | Database migration procedure | `python3 scripts/build-guarded-migration-apply.py <next migration> > /tmp/deploy/apply.sql` → dry run with `ROLLBACK` → apply | unchanged (operator-applied; Lovable never applied migrations) |
| 9 | GitHub synchronisation | `git fetch origin && git status -sb` on `main`; Lovable branch pushes arrive | in sync |
| 10 | Lovable cannot redeploy | ask Lovable to "deploy edge functions" → it must report no Supabase connection; inventory snapshot afterwards shows no version change | confirmed |
| 11 | Ruleset | `gh api repos/{owner}/{repo}/rulesets/27216063` → `bypass_actors: []`, rules include `pull_request` + `required_status_checks` (`Build · SSOT guards`, `PostgreSQL gates · …`) | enforced for admins too |
| 12 | Emergency access preserved and auditable | §3 break-glass: publisher `--ci-override "<reason>"` (still enforces clean tree, HEAD == origin/main, authorised slug, **Gate 2b security floor**, financial approval, publish-log row + inventory pre/post snapshots); detection stays silent only for logged `deployed` rows; rotate the break-glass token after use | one documented path; no silent path |

GitHub ruleset changes (owner): Settings → Rules → "main required CI including PostgreSQL gates" → remove the
Repository admin bypass; add **Require a pull request before merging** (0 approvals is acceptable for a solo owner,
the gate is CI); keep **Require status checks to pass** with strict up-to-date; add **Block force pushes** and
**Restrict deletions**. After this, the publisher's log commits must go through a PR as well — the script's
`git push origin HEAD:main` will be rejected; use `--no-commit` and push the log via PR, or allow a dedicated
`publish-log` bypass actor (the owner's choice; document whichever is chosen).

## 4a. Review: does `ops_detect_edge_bulk_deploy()` catch unauthorised single-function deployments?

Current detections (migration `20270310184000`):

| Case | Detected? | Severity |
|---|---|---|
| ≥10 functions with provider `updated_at` in one 5-min bucket (Lovable-style bulk) | yes | critical if any financial, else warning |
| **Financial** slug (`ops_edge_slug_is_financial`) version changed between the two latest snapshots without a `deployed` publish-log row | yes | critical |
| Non-financial slug version changed without a log row (e.g. `guest-trip-*`, `whatsapp-webhook`, auth functions) | **no** | — |
| Slug in inventory `retired` reappearing on the provider (restore outside the publisher) | **no** | — |
| New slug not in `authorised` appearing (new unmanaged function) | **no** | — |
| `verify_jwt` flipped true→false on an existing slug | **no** | — |
| Freshness | only compares the two latest snapshots; snapshots are taken by the publisher / retire script / `edge-inventory-snapshot.sh`, not on a schedule | — |

Extension — **implemented 2026-12-07 11:48 UTC** (approved 11:44 §5; migration `20270310188000`, commit `fb53382e`,
detection-only, no rollback/deletion/interruption):

| Rule | Fingerprint | Severity | Condition |
|---|---|---|---|
| a | `edge_bulk_deploy:<5-min bucket>` | critical | ≥10 slugs changed in one bucket (24 h window) |
| b | `edge_unlogged_financial_deploy:<slug>:<version>` | critical | financial slug version changed without a `deployed` publish-log row for that version |
| c | `edge_unlogged_deploy:<slug>:<version>` | warning; critical if security-sensitive (`ops_edge_slug_is_security_sensitive`) or `verify_jwt≠true` | any other slug version changed without a matching log row |
| d | `edge_retired_slug_restored:<slug>` | critical | slug present on the provider whose class is `retired` |
| e | `edge_unmanaged_slug_present:<slug>` | warning | slug present but not `authorised`/`imported` (suppressed while the class table is empty) |
| f | `edge_verify_jwt_changed:<slug>` | critical | `verify_jwt` differs between the two latest snapshots |
| g | `edge_artifact_checksum_drift:<slug>` | critical | `ezbr_sha256` changed with no version change, or deployed checksum ≠ `post_ezbr_sha256` of the latest `deployed` log row |

Class source: `ops_edge_inventory_class`, mirrored from `scripts/edge-function-inventory.json` by
`scripts/edge-inventory-class-sync.sh` — the publisher and retire script run it before their `publisher_pre` /
`retire_pre` snapshots so legitimate operations never alert (verified: publish `b026ff0e` and the 8 retirements produced
0 alerts; local fixture run produced exactly the 7 expected alerts and none for a publisher-logged slug).
Break-glass deployments must be recorded with a `deployed` log row (publisher `--ci-override`) to stay silent.

Scheduled snapshot (migration `20270310190000`, replaces the GitHub workflow — deleted): pg_cron
`edge-inventory-snapshot-request-6h` (`17 */6 * * *`) → `ops_edge_inventory_request()` issues one `net.http_get`
`GET https://api.supabase.com/v1/projects/thazislrdkjpvvghtvzo/functions` with a Vault-stored token;
`edge-inventory-snapshot-ingest-6h` (`20,23 */6 * * *`) → `ops_edge_inventory_ingest()` parses the response into
`ops_edge_function_inventory` (`source = 'scheduled'`) and audits every fetch in `ops_edge_inventory_fetch`.
Detection (`ops_detect_edge_bulk_deploy`) already runs every 5 min inside `ops_run_all_detections`. Failures are
visible: `edge_inventory_collection_failed:config` (token missing / duplicate / invalid), 
`edge_inventory_collection_failed:<request-minute>` (HTTP ≠ 200, timeout, parse, empty), `edge_inventory_stale`
(no snapshot of any source for > 7 h) — all critical `ops_alerts`. Nothing here deploys, deletes, rolls back or
changes a function. No deployment-capable credential exists in GitHub Actions.

Why not GitHub Actions: writing the snapshot through the Management API `database/query` needs **Database
Read+Write**, and an unscoped Supabase personal access token is full-access ("Legacy" badge). Scoped tokens
(`sbp_fc…`, per-project, per-resource read / read-write, expiry ≤ 1 year) can be limited to **Edge Functions: Read**
only — enough to list functions, unable to deploy, delete, change settings or run SQL. The database writes its own
rows, so that is the only external credential.

**Owner action (exact steps)**

1. Supabase Dashboard → Account → **Access Tokens** → *Generate new token* → choose **Scoped**:
   - Name: `edge-inventory-readonly`
   - Projects: **thazislrdkjpvvghtvzo only** (not organisation-wide)
   - Permissions: **Edge Functions → Read**; leave every other resource (Database, Auth, Storage, Secrets, Project
     settings, Billing, Organisation) at **No access**
   - Expiry: ≤ 1 year (set a calendar reminder; rotation = repeat these steps and update the Vault secret)
   - Copy the token once; it must start with `sbp_fc`. If the dialog offers only a non-scoped token, stop — do not
     use a full-access token.
2. Dashboard → project `thazislrdkjpvvghtvzo` → **Integrations → Vault → Secrets → New secret**:
   - Name: `edge_inventory_readonly_token` (exact)
   - Secret: the token
   - Description: `Scoped PAT, Edge Functions read-only, single project — scheduled inventory snapshot`
   Do not paste the token into chat, tickets, GitHub or the repository.
3. Reply "Vault secret set"; the operator then runs the live verification below (no secret value is read back).

Access verification (production, observed 2026-12-07 15:04 UTC)

| Surface | Finding |
|---|---|
| `vault.secrets` / `vault.decrypted_secrets` | `anon` / `authenticated`: no USAGE on schema `vault`, no table privilege. `service_role` and `supabase_read_only_user`: SELECT (platform default; `vault` is not in PostgREST `db_schema = public,graphql_public`, so the API key cannot reach it — only direct SQL as those roles). Pre-existing for the three existing Vault secrets. |
| `public.ops_edge_inventory_token()` | EXECUTE revoked from PUBLIC, anon, authenticated, service_role, supabase_read_only_user → only `postgres` (cron owner). The token never leaves the request function. |
| `public.ops_edge_inventory_request()` / `_ingest()` | EXECUTE revoked from PUBLIC, anon, authenticated, service_role. |
| `net.http_request_queue` (holds the Authorization header until the pg_net worker sends it) / `net._http_response` | ACL `=arwdDxtm/supabase_admin` — **PUBLIC has all privileges by pg_net default**. `postgres` cannot revoke it (REVOKE is a silent no-op: grantor is `supabase_admin`; verified locally and `postgres` is not superuser). Mitigations: `net` is not exposed by PostgREST, API roles cannot run arbitrary SQL, the queue row is deleted when sent (queue count 0 at rest), responses carry inventory JSON only (no request headers). **Note**: the same default already applies to every existing cron job that posts a Bearer header through `net.http_post` (service-role / internal tokens) — a platform limitation to record, not introduced here. |
| `public.ops_edge_inventory_fetch` | RLS on, no policies, `service_role` SELECT only (audit read); `postgres` owner. Rows contain status / HTTP code / error text — never the token. |
| Request retention | queue row: until sent (ms). Response: `pg_net.ttl = 6 hours`, then deleted by pg_net. Snapshot rows (`source='scheduled'`): 30 days (migration `20270310191000`); publisher / retire / manual snapshots kept as publish-log evidence. Fetch audit: 90 days. |
| Secret rotation | Create the new scoped PAT (same steps), then **update the existing Vault row in place** (Dashboard → Vault → edit `edge_inventory_readonly_token`, or `select vault.update_secret(id, '<new>')`). Do not create a second row with the same name — `ops_edge_inventory_token()` fails closed on duplicates (`EDGE_INVENTORY_READONLY_TOKEN_DUPLICATE`). Next request (≤ 6 h) uses the new token; then revoke the old PAT in the Dashboard. |
| Failure recovery | Any failure raises a critical `ops_alerts` row (`…collection_failed:config`, `…collection_failed:<minute>`, `edge_inventory_stale`). The first successful ingest afterwards resolves them with `resolved_reason = edge_inventory_ingest_recovered` (migration `20270310191000`, verified locally: 3 open → 3 resolved). Until the token is configured the `config` alert is re-raised each cycle by design. |

Cadence review (evidence, no change made)

- Authorised changes are snapshotted immediately (`publisher_pre` / `publisher_post`, `retire_pre` / `retire_post`), so detection latency only matters for **unauthorised** deployments (Lovable, Dashboard, a stray CLI): worst case = one scheduled interval + 3 min ingest = **6 h 3 min** today.
- Cost of hourly: 24 GET/day against a Management API limit of 120 req/min (observed `x-ratelimit-limit: 120`); 24 × 327 rows/day ≈ 7.8 k rows/day — with 30-day scheduled retention ≈ 235 k rows / ~90 MB upper bound (today: 11 587 rows = 4.4 MB for 35 snapshots). Detection (`ops_run_all_detections`) already runs every 5 min and compares the two latest snapshots regardless of cadence.
- Recommendation: move the request job to hourly (`17 * * * *`, ingest `20,23 * * * *`) **after** the token is configured and the first scheduled cycle has landed cleanly. For the security-sensitive class (financial + `verify_jwt` + WhatsApp slugs) 6 h is too long a blind window; 1 h keeps traffic negligible. Not changed — awaiting your approval.

Verification after configuration (operator, read-only SQL): `select public.ops_edge_inventory_request();` then after
≥ 10 s `select public.ops_edge_inventory_ingest();` → expect one `ingested` fetch with `functions ≈ 327`; latest
`ops_edge_function_inventory` row `source = 'scheduled'`; `ops_detect_edge_bulk_deploy()` → 0 alerts for the
authorised publications; the `edge_inventory_collection_failed:config` alert (raised while unconfigured) resolved by
the operator; token value absent from `ops_alerts`, `ops_edge_inventory_fetch`, cron logs. Then the first real
scheduled cycle (`17 */6`) must land before the rules are declared operational.

## 5. Current state (2026-12-07 11:25 UTC)

- Publisher: in force for 328 authorised slugs; 8 retired (`diag`, `wa-book-token`, `app-support-notify`, `password-recovery-link`, `sw-tb-chunk-0/1/2`, `admin-cust-pay1-historical-reconcile`); 0 unmanaged. Provider inventory 327 live slugs = 328 authorised − `node_modules` (a non-function directory listed in `authorised`; every live slug is authorised, every authorised function is live — verified 11:25 UTC).
- Lovable Supabase integration: **still connected** (owner action pending).
- Ruleset 27216063: required checks present, **admin bypass still "always"** (every push today printed
  `Bypassed rule violations`).
