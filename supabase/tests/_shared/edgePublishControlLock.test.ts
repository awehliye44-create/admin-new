// Lock: controlled Edge publication (directive 2026-12-07 §3).
// One authoritative publisher, exclusive lock, append-only publish log, inventory snapshots,
// bulk-deployment detection. If this fails, fix the scripts/migrations — never soften the lock.
import { assert, assertEquals, assertMatch } from "https://deno.land/std@0.224.0/assert/mod.ts";

const root = new URL("../../../", import.meta.url).pathname;
const read = (p: string) => Deno.readTextFileSync(root + p);

const publisher = read("scripts/publish-edge-functions.sh");
const snapshot = read("scripts/edge-inventory-snapshot.sh");
const inventory = JSON.parse(read("scripts/edge-function-inventory.json"));
const mig184 = read("supabase/migrations/20270310184000_edge_publish_log_lock_inventory_bulk_deploy_detection.sql");
const mig185 = read("supabase/migrations/20270310185000_register_ops_detect_edge_bulk_deploy.sql");
const finRe = read("scripts/compare-financial-edge-inventory.py");

function exists(path: string): boolean {
  try { Deno.statSync(path); return true; } catch { return false; }
}

Deno.test("publisher enforces every mandatory gate in order", () => {
  assertMatch(publisher, /--slugs is required \(explicit list, never all\)/);
  assertMatch(publisher, /git status --porcelain\)" \] \|\| fail "working tree not clean"/);
  assertMatch(publisher, /HEAD \(\$HEAD_SHA\) != origin\/main/);
  assertMatch(publisher, /is not in scripts\/edge-function-inventory\.json authorised list/);
  assertMatch(publisher, /CI for \$SRC_SHA is '\$CI_CONCLUSION'/);
  assertMatch(publisher, /require --approve-financial/);
  assertMatch(publisher, /UPDATE public\.ops_edge_publish_lock SET holder=/);
  assertMatch(publisher, /publish lock held by another operator/);
  // deploys only the explicit slug, never a directory-wide deploy
  assertMatch(publisher, /supabase functions deploy "\$s" --project-ref "\$PROJECT_REF"/);
  assert(!/functions deploy\s+--project-ref/.test(publisher), "no slug-less (all functions) deploy");
  // pre/post snapshots + verification of version advance and verify_jwt stability
  assertMatch(publisher, /snapshot "publisher_pre"/);
  assertMatch(publisher, /snapshot "publisher_post"/);
  assertMatch(publisher, /OUTCOME="verify_failed"/);
  assertMatch(publisher, /PRE_JWT" != "\$POST_JWT"/);
  // publish log: DB row + git-tracked JSONL with git sha, function tree sha, shared tree sha
  assertMatch(publisher, /INSERT INTO public\.ops_edge_publish_log/);
  assertMatch(publisher, /docs\/edge_publish_log\/publish-log\.jsonl/);
  assertMatch(publisher, /git rev-parse "\$SRC_SHA:supabase\/functions\/\$s"/);
  assertMatch(publisher, /git rev-parse "\$SRC_SHA:supabase\/functions\/_shared"/);
  // rollback is traceable to a commit on origin/main
  assertMatch(publisher, /rollback target is not on origin\/main/);
});

Deno.test("publisher financial classification matches #92E FIN_RE", () => {
  // Python literal is split across adjacent r"..." strings — join the fragments.
  const pyBlock = finRe.match(/FIN_RE\s*=\s*re\.compile\(([\s\S]*?)re\.I/)?.[1] ?? "";
  const pyRe = [...pyBlock.matchAll(/r"([^"]*)"/g)].map((m) => m[1]).join("");
  const shRe = publisher.match(/^FIN_RE='(.+)'$/m)?.[1];
  const sqlRe = mig184.match(/p_slug ~\* '(\(.+?\))'/)?.[1];
  assert(pyRe && shRe && sqlRe, "all three FIN_RE definitions present");
  const words = (s: string) => s.replace(/[()]/g, "").split("|").map((w) => w.trim()).filter(Boolean).sort();
  assertEquals(words(shRe!), words(pyRe));
  assertEquals(words(sqlRe!), words(pyRe));
});

Deno.test("inventory snapshot never mutates deployments and writes to ops_edge_function_inventory", () => {
  assertMatch(snapshot, /INSERT INTO public\.ops_edge_function_inventory/);
  assert(!/functions deploy/.test(snapshot));
  assert(!/DELETE|UPDATE/.test(snapshot));
});

Deno.test("authorised inventory = main-branch function directories; unmanaged slugs are not publishable", () => {
  const dirs = [...Deno.readDirSync(root + "supabase/functions")]
    .filter((e) => e.isDirectory && !e.name.startsWith("_"))
    .map((e) => e.name)
    .sort();
  assertEquals(inventory.authorised, dirs);
  const unmanaged = Object.keys(inventory.unmanaged_deployed);
  const retired = Object.keys(inventory.retired ?? {});
  // 11 investigated 2026-12-07: app-support-chat, corporate-trip-invoice, driver-passenger-fare-records imported (live consumers); the rest are unmanaged or retired.
  assertEquals(unmanaged.length + retired.length, 8);
  assertEquals(unmanaged.length, 0);
  for (const slug of unmanaged) {
    assert(!inventory.authorised.includes(slug), `${slug} must not be authorised while unmanaged`);
    assert(inventory.unmanaged_deployed[slug].action, `${slug} needs a recorded action`);
  }
  for (const slug of retired) {
    assert(!inventory.authorised.includes(slug), `${slug} retired must never be authorised`);
    assert(!dirs.includes(slug), `${slug} retired must have no supabase/functions dir (tree deploys cannot restore it)`);
    const r = inventory.retired[slug];
    assert(r.approval && r.evidence_dir && r.source_manifest_sha256, `${slug} retirement needs approval + evidence`);
    assert(Deno.statSync(root + r.evidence_dir + "/metadata.json").isFile, `${slug} evidence metadata.json missing`);
    assert(Deno.statSync(root + r.evidence_dir + "/source.sha256").isFile, `${slug} evidence source.sha256 missing`);
  }
});

Deno.test("controlled retirement: dedicated script, evidence before delete, publisher refuses retired slugs", () => {
  const retire = Deno.readTextFileSync(root + "scripts/retire-edge-function.sh");
  assertMatch(retire, /supabase functions download "\$SLUG"/);
  assertMatch(retire, /supabase functions delete "\$SLUG"/);
  assert(retire.indexOf('supabase functions download "$SLUG"') < retire.indexOf('supabase functions delete "$SLUG"'), "evidence must be captured before delete");
  assertMatch(retire, /\[ ! -e "\$ROOT\/supabase\/functions\/\$SLUG" \] \|\| fail/);
  assertMatch(retire, /slug is authorised \(managed\)/);
  assertMatch(retire, /case "\$API_POST" in 404\)/);
  assertMatch(retire, /-o \/dev\/null -w '%\{http_code\} %\{size_download\}'/); // probes never print bodies
  assert(!/functions deploy/.test(retire));
  assertMatch(publisher, /is RETIRED \(scripts\/edge-function-inventory\.json\)/);
  const mig187 = Deno.readTextFileSync(root + "supabase/migrations/20270310187000_ops_edge_publish_log_retired_outcome.sql");
  assertMatch(mig187, /CHECK \(outcome IN \('deployed', 'dry_run', 'failed', 'verify_failed', 'retired', 'retire_failed'\)\)/);
});

Deno.test("migrations: append-only publish log, singleton lock, bulk detection registered", () => {
  assertMatch(mig184, /CREATE TABLE IF NOT EXISTS public\.ops_edge_publish_lock/);
  assertMatch(mig184, /CREATE TABLE IF NOT EXISTS public\.ops_edge_publish_log/);
  assertMatch(mig184, /CREATE TABLE IF NOT EXISTS public\.ops_edge_function_inventory/);
  assertMatch(mig184, /ops_edge_publish_log_append_only/);
  assertMatch(mig184, /CHECK \(outcome IN \('deployed', ?'dry_run', ?'failed', ?'verify_failed'\)\)/);
  assertMatch(mig184, /FUNCTION public\.ops_detect_edge_bulk_deploy\(\)/);
  assertMatch(mig184, /edge_bulk_deploy:/);
  assertMatch(mig184, /edge_unlogged_financial_deploy:/);
  assertMatch(mig184, /REVOKE ALL ON public\.ops_edge_publish_lock, public\.ops_edge_publish_log, public\.ops_edge_function_inventory FROM PUBLIC, anon, authenticated/);
  assertMatch(mig185, /SELECT (public\.)?ops_detect_edge_bulk_deploy\(\) INTO v_partial; v_results := v_results \|\| v_partial/);
});

Deno.test("expanded detection (2026-12-07 §5): single-function, retired-restored, unmanaged, verify_jwt, checksum drift — detect only", () => {
  const mig188 = Deno.readTextFileSync(root + "supabase/migrations/20270310188000_ops_edge_deploy_detection_single_function.sql");
  assertMatch(mig188, /CREATE TABLE IF NOT EXISTS public\.ops_edge_inventory_class/);
  for (const fp of [
    "edge_unlogged_financial_deploy:", "edge_unlogged_deploy:", "edge_retired_slug_restored:",
    "edge_unmanaged_slug_present:", "edge_verify_jwt_changed:", "edge_artifact_checksum_drift:",
  ]) assert(mig188.includes(fp), `missing rule ${fp}`);
  // Legitimate publisher deployments are excluded by their 'deployed' log row for the same post_version.
  assertMatch(mig188, /l\.outcome = 'deployed' AND l\.post_version = cur\.version/);
  // Detect only: no deploy / delete / rollback inside the detection migration.
  assert(!/functions (deploy|delete)|DELETE FROM public\.ops_edge_function_inventory/.test(mig188));
  const sync = Deno.readTextFileSync(root + "scripts/edge-inventory-class-sync.sh");
  assertMatch(sync, /ops_edge_inventory_class/);
  assert(!/functions (deploy|delete)/.test(sync));
  assertMatch(publisher, /class_sync "publisher_pre"/);
  assertMatch(Deno.readTextFileSync(root + "scripts/retire-edge-function.sh"), /class_sync "retire_pre"/);
  // Scheduled snapshot lives in the database (pg_net + Vault), not in GitHub Actions: no deployment-capable
  // credential outside the controlled publisher, detect-only, failure is visible as an ops alert.
  assert(!exists(root + ".github/workflows/edge-inventory-detection.yml"));
  const mig190 = Deno.readTextFileSync(root + "supabase/migrations/20270310190000_ops_edge_inventory_scheduled_snapshot_pg_net.sql");
  assertMatch(mig190, /vault\.decrypted_secrets ds WHERE ds\.name = 'edge_inventory_readonly_token'/);
  assertMatch(mig190, /net\.http_get\(/);
  assertMatch(mig190, /https:\/\/api\.supabase\.com\/v1\/projects\/thazislrdkjpvvghtvzo\/functions/);
  assertMatch(mig190, /'edge_inventory_collection_failed:config'/);
  assertMatch(mig190, /'edge_inventory_collection_failed:' \|\|/);
  assertMatch(mig190, /'edge_inventory_stale'/);
  assertMatch(mig190, /INSERT INTO public\.ops_edge_function_inventory/);
  assertMatch(mig190, /'scheduled'/);
  assertMatch(mig190, /REVOKE ALL ON FUNCTION public\.ops_edge_inventory_token\(\) FROM PUBLIC, anon, authenticated, service_role/);
  assert(!/functions (deploy|delete)|DELETE FROM public\.ops_edge_function_inventory|database\/query/.test(mig190));
  // Recovery + retention follow-up: successful ingest clears the collection alerts; only *scheduled*
  // snapshots age out (publisher / retire / manual snapshots are publish-log evidence and are kept).
  const mig191 = Deno.readTextFileSync(root + "supabase/migrations/20270310191000_ops_edge_inventory_recovery_and_retention.sql");
  assertMatch(mig191, /'edge_inventory_ingest_recovered'/);
  assertMatch(mig191, /WHERE source = 'scheduled' AND snapshot_at < now\(\) - interval '30 days'/);
  assert(!/DELETE FROM public\.ops_edge_function_inventory\s+WHERE snapshot_at/.test(mig191));
  assert(!/functions (deploy|delete)|database\/query/.test(mig191));
});

Deno.test("D3 (2026-12-07): deployment detection is artifact/config based — provider version counter alone never alerts", () => {
  const mig194 = Deno.readTextFileSync(root + "supabase/migrations/20270310194000_ops_edge_deploy_detection_artifact_based.sql");
  // Change classifier: artifact (checksum) → config (verify_jwt / entrypoint) → redeploy (updated_at) → counter_only → none.
  assertMatch(mig194, /CREATE OR REPLACE FUNCTION public\.ops_edge_classify_change\(/);
  assertMatch(mig194, /WHEN p_cur_ezbr IS DISTINCT FROM p_prev_ezbr\s+AND p_cur_ezbr IS NOT NULL AND p_prev_ezbr IS NOT NULL THEN 'artifact'/);
  assertMatch(mig194, /\(p_cur_ezbr IS NULL OR p_prev_ezbr IS NULL\)[\s\S]*THEN 'artifact'\s+-- checksum unavailable: fail closed/);
  assertMatch(mig194, /p_cur_verify_jwt IS DISTINCT FROM p_prev_verify_jwt\s+OR p_cur_entrypoint IS DISTINCT FROM p_prev_entrypoint THEN 'config'/);
  assertMatch(mig194, /p_cur_updated_at\) IS DISTINCT FROM date_trunc\('second', p_prev_updated_at\) THEN 'redeploy'/);
  assertMatch(mig194, /WHEN p_cur_version IS DISTINCT FROM p_prev_version THEN 'counter_only'/);
  // Publisher record matches by artifact checksum; version only when the checksum is unavailable.
  assertMatch(mig194, /CREATE OR REPLACE FUNCTION public\.ops_edge_publisher_record_matches\(p_slug text, p_ezbr text, p_version integer\)/);
  assertMatch(mig194, /\(p_ezbr IS NOT NULL AND l\.post_ezbr_sha256 = p_ezbr\)\s+OR \(p_ezbr IS NULL AND l\.post_version = p_version\)/);
  // (b)+(c) alert only on artifact/config changes without a matching publisher record.
  assertMatch(mig194, /\) IN \('artifact', 'config'\)\s+AND NOT public\.ops_edge_publisher_record_matches\(cur\.slug, cur\.ezbr_sha256, cur\.version\)/);
  assert(!/cur\.version IS DISTINCT FROM prev\.version\s+AND NOT EXISTS/.test(mig194), "version-only comparison must not drive unlogged-deploy alerts");
  // Same-artifact redeploy is a warning; counter-only is a non-alerting event (p_create_alert = false), once per snapshot.
  assertMatch(mig194, /= 'redeploy'\s+AND NOT public\.ops_edge_publisher_record_matches/);
  assertMatch(mig194, /'edge_unlogged_redeploy_same_artifact:'/);
  assertMatch(mig194, /'edge_version_counter_drift', 'backend', 'info', 'backend',[\s\S]*?\n\s+false\s*\n\s+\);/);
  assertMatch(mig194, /e\.event_type = 'edge_version_counter_drift'\s+AND e\.metadata->>'snapshot_id' = v_latest::text/);
  // Preserved rules.
  for (const fp of [
    "edge_bulk_deploy:", "edge_unlogged_financial_deploy:", "edge_unlogged_deploy:", "edge_retired_slug_restored:",
    "edge_unmanaged_slug_present:", "edge_verify_jwt_changed:", "edge_artifact_checksum_drift:",
  ]) assert(mig194.includes(fp), `missing rule ${fp}`);
  // Detect only.
  assert(!/functions (deploy|delete)|DELETE FROM public\.ops_edge_function_inventory|database\/query/.test(mig194));
  assertMatch(mig194, /REVOKE ALL ON FUNCTION public\.ops_detect_edge_bulk_deploy\(\) FROM PUBLIC, anon, authenticated;/);
});

Deno.test("historical bulk alert reconciliation skips only evidence-resolved fingerprints (future buckets still alert)", () => {
  const mig195 = Deno.readTextFileSync(root + "supabase/migrations/20270310196000_ops_edge_bulk_deploy_historical_reconcile.sql");
  assertMatch(mig195, /fingerprint = 'edge_bulk_deploy:2026-12-07T06:55'/);
  assertMatch(mig195, /'resolution', 'historical_reconciled'/);
  assertMatch(mig195, /COALESCE\(a\.metadata->>'resolution', ''\) = 'historical_reconciled'/);
  assertMatch(mig195, /evidence_snapshot_id', '70b480df-f00d-4491-9ec9-858b3e4db956'/);
  assert(!/DELETE FROM public\.ops_alerts/.test(mig195));
  assert(!/functions (deploy|delete)|database\/query/.test(mig195));
  // Detector body retained (artifact/config rules still present).
  assertMatch(mig195, /\) IN \('artifact', 'config'\)\s+AND NOT public\.ops_edge_publisher_record_matches/);
  assertMatch(mig195, /'edge_version_counter_drift'/);
});
