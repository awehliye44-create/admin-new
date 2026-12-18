/**
 * Admin create personal voucher — service_role insert after admin gate.
 * Avoids fragile direct client INSERT under RLS (FIN-PV-ADMIN-RLS).
 */
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { requireAdminOrService } from "../_shared/callerGate.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type",
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const gate = await requireAdminOrService(req);
    if (!gate.ok) return gate.response;

    const body = await req.json().catch(() => ({})) as {
      customer_id?: string;
      code?: string;
      discount_type?: string;
      discount_value?: number;
      min_fare?: number;
      max_uses?: number;
      expires_at?: string | null;
      is_active?: boolean;
      notes?: string | null;
    };

    const customerId = String(body.customer_id ?? "").trim();
    const code = String(body.code ?? "").trim().toUpperCase();
    const discountType = String(body.discount_type ?? "").trim();
    const discountValue = Number(body.discount_value);
    const minFare = Number(body.min_fare ?? 0);
    const maxUses = Math.round(Number(body.max_uses ?? 1));
    const notes = body.notes != null ? String(body.notes).trim() || null : null;
    const isActive = body.is_active !== false;
    const expiresAt = body.expires_at
      ? new Date(String(body.expires_at)).toISOString()
      : null;

    if (!customerId || !code) {
      return json({ success: false, error: "customer_id and code required" }, 400);
    }
    if (discountType !== "fixed" && discountType !== "percent") {
      return json({ success: false, error: "discount_type must be fixed or percent" }, 400);
    }
    if (!Number.isFinite(discountValue) || discountValue <= 0) {
      return json({ success: false, error: "discount_value must be > 0" }, 400);
    }
    if (discountType === "percent" && discountValue > 100) {
      return json({ success: false, error: "percent discount cannot exceed 100" }, 400);
    }
    if (!Number.isFinite(maxUses) || maxUses < 1) {
      return json({ success: false, error: "max_uses must be >= 1" }, 400);
    }
    if (!Number.isFinite(minFare) || minFare < 0) {
      return json({ success: false, error: "min_fare must be >= 0" }, 400);
    }

    const admin = createClient(
      Deno.env.get("SUPABASE_URL")!,
      Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
      { auth: { persistSession: false } },
    );

    const { data: customer, error: customerErr } = await admin
      .from("customers")
      .select("id")
      .eq("id", customerId)
      .maybeSingle();
    if (customerErr || !customer) {
      return json({ success: false, error: "customer_not_found" }, 404);
    }

    const payload = {
      customer_id: customerId,
      code,
      discount_type: discountType,
      discount_value: discountValue,
      min_fare: minFare,
      max_uses: maxUses,
      expires_at: expiresAt,
      is_active: isActive,
      notes,
      created_by: gate.userId,
      used_count: 0,
    };

    const { data, error } = await admin
      .from("customer_personal_vouchers")
      .insert([payload])
      .select("id, code, customer_id, discount_type, discount_value, max_uses, expires_at, is_active")
      .single();

    if (error) {
      const msg = error.message || "insert_failed";
      if (/duplicate|unique/i.test(msg)) {
        return json({ success: false, error: "code_already_exists", message: msg }, 409);
      }
      return json({ success: false, error: "insert_failed", message: msg }, 500);
    }

    return json({ success: true, voucher: data });
  } catch (e) {
    console.error("[admin-create-personal-voucher]", e);
    return json({
      success: false,
      error: "unexpected",
      message: e instanceof Error ? e.message : String(e),
    }, 500);
  }
});
