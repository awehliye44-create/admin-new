import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { z } from "https://esm.sh/zod@3.23.8";
import {
  corsHeaders,
  jsonResponse,
  requireAdminOrStaff,
  requirePageAccess,
} from "../_shared/adminPaymentGate.ts";

const exportFilters = {
  start: z.string().datetime(),
  end: z.string().datetime(),
  council: z.string().trim().max(200).nullish(),
  driver_code: z.string().trim().max(40).nullish(),
  service_area_id: z.string().uuid().nullish(),
  status: z.string().trim().max(60).nullish(),
};

const requestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("details"), trip_id: z.string().uuid() }),
  z.object({ action: z.literal("options") }),
  // One page of matching records; the first page of a retrieval is logged as a preview.
  z.object({
    action: z.literal("export"),
    ...exportFilters,
    offset: z.number().int().min(0).max(5_000_000).default(0),
  }),
  // Logs the file an administrator produced from the retrieved records.
  z.object({
    action: z.literal("record_export"),
    ...exportFilters,
    format: z.enum(["csv", "pdf"]),
  }),
  // Owner-only correction of a finished booking; always logged with its reason.
  z.object({
    action: z.literal("correct"),
    trip_id: z.string().uuid(),
    reason: z.string().trim().min(5).max(500),
    changes: z.object({
      passenger_name: z.string().max(200).nullable(),
      passenger_phone: z.string().max(40).nullable(),
      pickup_address: z.string().min(1).max(500),
      dropoff_address: z.string().min(1).max(500),
      cancellation_reason: z.string().max(500).nullable(),
    }).partial().strict().refine((value) => Object.keys(value).length > 0, "No corrections supplied"),
  }),
]);

type RegisterPayload = {
  ok?: boolean;
  code?: string;
  error?: string;
  count?: number;
};

const STATUS_BY_CODE: Record<string, number> = {
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  INVALID_DATE_RANGE: 400,
  INVALID_FORMAT: 400,
  REASON_REQUIRED: 400,
  NO_CHANGES: 400,
  FIELD_NOT_CORRECTABLE: 400,
  ADDRESS_REQUIRED: 400,
  NOT_FINISHED: 409,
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
    // The database records who exported or corrected; a backend caller has no staff identity.
    const actorUserId = pageGate.userId === "service-role" ? null : pageGate.userId;
    const exportArgs = (filters: {
      start: string;
      end: string;
      council?: string | null;
      driver_code?: string | null;
      service_area_id?: string | null;
      status?: string | null;
    }) => ({
      p_start: filters.start,
      p_end: filters.end,
      p_council: filters.council || null,
      p_driver_code: filters.driver_code || null,
      p_service_area_id: filters.service_area_id || null,
      p_status: filters.status || null,
      p_actor_user_id: actorUserId,
    });

    const rpc = body.action === "details"
      ? pageGate.supabase.rpc("admin_trip_licensing_details", { p_trip_id: body.trip_id })
      : body.action === "options"
        ? pageGate.supabase.rpc("admin_booking_register_filter_options")
        : body.action === "export"
          ? pageGate.supabase.rpc("admin_booking_register_export", {
            ...exportArgs(body),
            p_format: "preview",
            p_offset: body.offset,
          })
          : body.action === "record_export"
            ? pageGate.supabase.rpc("admin_booking_register_export", {
              ...exportArgs(body),
              p_format: body.format,
              p_limit: 1,
              p_offset: 0,
            })
            : pageGate.supabase.rpc("admin_correct_trip_record", {
              p_trip_id: body.trip_id,
              p_changes: body.changes,
              p_reason: body.reason,
              p_actor_user_id: actorUserId,
            });

    const { data, error } = await rpc;
    if (error) {
      console.error("[admin-booking-register] database call failed", {
        action: body.action,
        code: error.code,
        message: error.message,
      });
      return jsonResponse({ ok: false, code: "READ_FAILED", error: "Could not retrieve booking records" }, 500);
    }

    const payload = (data ?? {}) as RegisterPayload;
    if (payload.ok !== true) {
      return jsonResponse(payload, STATUS_BY_CODE[payload.code ?? ""] ?? 500);
    }
    if (body.action === "record_export") {
      return jsonResponse({ ok: true, count: payload.count ?? 0 });
    }
    return jsonResponse(payload);
  } catch (error) {
    console.error("[admin-booking-register] unexpected failure", error);
    return jsonResponse({ ok: false, code: "UNEXPECTED_FAILURE", error: "Could not retrieve booking records" }, 500);
  }
});
