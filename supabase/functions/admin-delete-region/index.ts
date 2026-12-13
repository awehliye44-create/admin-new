import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import {
  corsHeaders,
  jsonResponse,
  requireAdminOrStaff,
  requirePageAccess,
} from "../_shared/adminPaymentGate.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return jsonResponse({ success: false, error: "Method not allowed" }, 405);

  const staffGate = await requireAdminOrStaff(req);
  if (!staffGate.ok) return staffGate.response;
  const pageGate = await requirePageAccess(staffGate, "regions");
  if (!pageGate.ok) return pageGate.response;

  try {
    const body = await req.json().catch(() => ({})) as { region_id?: unknown };
    const regionId = typeof body.region_id === "string" ? body.region_id : "";
    if (!UUID_PATTERN.test(regionId)) {
      return jsonResponse({ success: false, error: "A valid region is required." }, 400);
    }

    const { data, error } = await pageGate.supabase.rpc("admin_delete_region", {
      p_region_id: regionId,
    });

    if (error) {
      console.error("[admin-delete-region] rpc failed", { code: error.code, message: error.message });
      const expectedBlock = error.code === "P0001" || error.code === "P0002";
      return jsonResponse(
        { success: false, error: expectedBlock ? error.message : "Failed to delete region." },
        expectedBlock ? 400 : 500,
      );
    }

    return jsonResponse({ success: true, outcome: "deleted", region_id: regionId, data });
  } catch (error) {
    console.error("[admin-delete-region] unexpected failure", error);
    return jsonResponse({ success: false, error: "Failed to delete region." }, 500);
  }
});
