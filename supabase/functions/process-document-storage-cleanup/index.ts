/**
 * Durable consumer for document_storage_cleanup_queue.
 *
 * pg_cron (every 5 min) → net.http_post. Service-role / cron-secret auth only.
 * Deletes superseded storage objects via the Storage API (direct storage.objects
 * DELETE is forbidden). Never deletes a path still referenced by a current document
 * (claim RPC marks those skipped_still_current_reference).
 *
 * Body (optional): { limit?: number, dry_run?: boolean }
 *
 * Do not deploy until Owner approve (with the single-vehicle migration set).
 */
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { assertCronOrServiceRoleAuth } from "../_shared/cronEdgeAuth.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-onecab-cron-secret",
  "Content-Type": "application/json",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: corsHeaders });
}

type ClaimRow = { id: string; bucket_id: string; object_path: string };

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    /* empty ok */
  }

  const auth = await assertCronOrServiceRoleAuth(req, body);
  if (!auth.ok) return auth.response;

  const supabaseUrl = Deno.env.get("SUPABASE_URL")?.trim() ?? "";
  const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")?.trim() ?? "";
  if (!supabaseUrl || !serviceKey) return json({ error: "db_unconfigured" }, 503);

  const client = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
  const limit = Math.max(1, Math.min(Number(body.limit ?? 50) || 50, 200));
  const dryRun = body.dry_run === true;

  const { data: claimed, error: claimErr } = await client.rpc(
    "claim_document_storage_cleanup_batch",
    { p_limit: limit },
  );
  if (claimErr) {
    console.error("[process-document-storage-cleanup] claim failed", claimErr.message);
    return json({ ok: false, error: "claim_failed" }, 500);
  }

  const rows = (claimed ?? []) as ClaimRow[];
  let deleted = 0;
  let failed = 0;
  let skippedDry = 0;

  for (const row of rows) {
    if (dryRun) {
      skippedDry += 1;
      continue;
    }
    const bucket = row.bucket_id || "driver-documents";
    const { error: delErr } = await client.storage.from(bucket).remove([row.object_path]);
    if (delErr) {
      failed += 1;
      await client.rpc("complete_document_storage_cleanup", {
        p_id: row.id,
        p_ok: false,
        p_error: delErr.message,
      });
      continue;
    }
    deleted += 1;
    await client.rpc("complete_document_storage_cleanup", {
      p_id: row.id,
      p_ok: true,
      p_error: null,
    });
  }

  const summary = {
    ok: true,
    dry_run: dryRun,
    claimed: rows.length,
    deleted,
    failed,
    skipped_dry_run: skippedDry,
  };
  console.info("[process-document-storage-cleanup] done", summary);
  return json(summary);
});
