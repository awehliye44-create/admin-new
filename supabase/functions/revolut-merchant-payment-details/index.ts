// Fetches a single Revolut Merchant payment or order and maps it to the ONECAB
// reconciliation shape. Admin-only. Read-only — does not mutate DB.
//
// POST { payment_id: string, environment?: "live" | "sandbox" }
// POST { order_id: string, environment?: "live" | "sandbox" }  — merchant GET /orders/{id}
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { corsHeaders } from "../_shared/corsHeaders.ts";
import {
  getRevolutMerchantPayment,
  mapRevolutPaymentToOnecab,
} from "../_shared/revolutApi.ts";
import { retrieveRevolutOrder } from "../_shared/revolutOrders.ts";

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);

  try {
    const authHeader = req.headers.get("Authorization") ?? "";
    if (!authHeader.startsWith("Bearer ")) return json({ error: "missing_auth" }, 401);

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const userClient = createClient(supabaseUrl, anonKey, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: userData, error: userErr } = await userClient.auth.getUser();
    if (userErr || !userData.user) return json({ error: "unauthorized" }, 401);

    const admin = createClient(supabaseUrl, serviceKey);
    const { data: roleRow } = await admin
      .from("user_roles")
      .select("role")
      .eq("user_id", userData.user.id)
      .eq("role", "admin")
      .maybeSingle();
    if (!roleRow) return json({ error: "forbidden" }, 403);

    const body = await req.json().catch(() => ({}));
    const paymentId = typeof body?.payment_id === "string" ? body.payment_id.trim() : "";
    const orderId = typeof body?.order_id === "string" ? body.order_id.trim() : "";
    if (!paymentId && !orderId) return json({ error: "missing_payment_id_or_order_id" }, 400);
    const environment = body?.environment === "sandbox" ? "sandbox" : "live";

    const secretKey = Deno.env.get("REVOLUT_MERCHANT_SECRET_KEY");
    if (!secretKey) return json({ error: "missing_revolut_secret" }, 500);

    if (orderId) {
      const order = await retrieveRevolutOrder(environment, secretKey, orderId);
      const payments = Array.isArray((order as { payments?: unknown[] }).payments)
        ? (order as { payments: Array<Record<string, unknown>> }).payments
        : [];
      const capturedPence = payments.reduce((sum, p) => {
        const state = String(p?.state ?? p?.status ?? "").toUpperCase();
        if (state !== "CAPTURED" && state !== "COMPLETED") return sum;
        return sum + Number(p?.amount ?? p?.captured_amount ?? 0);
      }, 0);
      return json({
        resource: "order",
        order: {
          id: order.id,
          state: order.state ?? null,
          amount: order.amount ?? null,
          currency: order.currency ?? null,
          captured_amount: (order as { captured_amount?: number | null }).captured_amount ?? null,
          refunded_amount: (order as { refunded_amount?: number | null }).refunded_amount ?? null,
          created_at: (order as { created_at?: string | null }).created_at ?? null,
          updated_at: (order as { updated_at?: string | null }).updated_at ?? null,
          payments_count: payments.length,
          payments_captured_pence: capturedPence,
          payments: payments.map((p) => ({
            id: p?.id ?? null,
            state: p?.state ?? p?.status ?? null,
            amount: p?.amount ?? null,
            captured_amount: p?.captured_amount ?? null,
          })),
        },
      });
    }

    const payment = await getRevolutMerchantPayment({
      environment,
      secretKey,
      paymentId,
    });
    return json({ resource: "payment", payment: mapRevolutPaymentToOnecab(payment) });
  } catch (err) {
    const anyErr = err as { status?: number; message?: string; body?: unknown };
    return json(
      { error: anyErr?.message ?? "internal_error", details: anyErr?.body ?? null },
      anyErr?.status && anyErr.status >= 400 && anyErr.status < 600 ? anyErr.status : 500,
    );
  }
});

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
