import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import { deliverDriverStatement } from "../../_shared/deliverDriverStatement.ts";

/**
 * Place a generated statement in the driver's own account.
 * Portal visibility does not require email provider acceptance.
 */
export async function publishStatementToDriverAccount(
  supabase: SupabaseClient,
  invoiceId: string,
): Promise<{ ok: boolean; error?: string }> {
  const delivered = await deliverDriverStatement(supabase, invoiceId, {
    regeneratePdf: false,
    markSent: true,
  });
  if (!delivered.success) return { ok: false, error: delivered.error ?? "portal_publish_failed" };
  return { ok: true };
}
