import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { z } from "https://esm.sh/zod@3.23.8";
import {
  corsHeaders,
  jsonResponse,
  requireAdminOrStaff,
  requirePageAccess,
} from "../_shared/adminPaymentGate.ts";

const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("details"), trip_id: z.string().uuid() }),
  z.object({ action: z.literal("options") }),
  z.object({
    action: z.literal("export"),
    start: z.string().datetime(),
    end: z.string().datetime(),
    council: z.string().trim().max(200).nullish(),
  }),
]);

type RegisterPayload = {
  ok?: boolean;
  code?: string;
  error?: string;
};

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") {
    return jsonResponse({ ok: false, code: "METHOD_NOT_ALLOWED", error: "Method not allowed" }, 405);
  }

  const staffGate = await requireAdminOrStaff(req);
  if (!staffGate.ok) return staffGate.response;
  const pageGate = await requirePageAccess(staffGate, "trip-history");
  if (!pageGate.ok) return pageGate.response;

  try {
    const parsed = requestSchema.safeParse(await req.json().catch(() => null));
    if (!parsed.success) {
      return jsonResponse({
        ok: false,
        code: "INVALID_REQUEST",
        error: "Invalid booking register request",
        fields: parsed.error.flatten().fieldErrors,
      }, 400);
    }

    const body = parsed.data;
    const rpc = body.action === "details"
      ? pageGate.supabase.rpc("admin_trip_licensing_details", { p_trip_id: body.trip_id })
      : body.action === "options"
        ? pageGate.supabase.rpc("admin_booking_register_filter_options")
        : pageGate.supabase.rpc("admin_booking_register_export", {
          p_start: body.start,
          p_end: body.end,
          p_council: body.council || null,
        });

    const { data, error } = await rpc;
    if (error) {
      console.error("[admin-booking-register] database read failed", {
        action: body.action,
        code: error.code,
        message: error.message,
      });
      return jsonResponse({ ok: false, code: "READ_FAILED", error: "Could not retrieve booking records" }, 500);
    }

    const payload = (data ?? {}) as RegisterPayload;
    if (payload.ok !== true) {
      const status = payload.code === "FORBIDDEN"
        ? 403
        : payload.code === "NOT_FOUND"
          ? 404
          : payload.code === "INVALID_DATE_RANGE"
            ? 400
            : 500;
      return jsonResponse(payload, status);
    }
    return jsonResponse(payload);
  } catch (error) {
    console.error("[admin-booking-register] unexpected failure", error);
    return jsonResponse({ ok: false, code: "UNEXPECTED_FAILURE", error: "Could not retrieve booking records" }, 500);
  }
});
