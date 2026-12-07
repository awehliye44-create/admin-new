import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import {
  handleCORSPreflight,
  successResponse,
  errorResponse,
  validationErrorResponse,
  isValidUUID,
} from "../_shared/security.ts";
// Single invoice pipeline: the shared handler enforces the payment eligibility
// gate (tripInvoicePaymentStateSSOT) and owns PDF/invoice-number allocation, so
// a customer "view"/"download" can never produce a receipt that the authoritative
// gate blocks (2026-12-07). lib/tripInvoiceService.ts is retained for
// backward compatibility of its exports only.
import { handleTripInvoiceAction } from "../_shared/tripInvoice.ts";
import { isTripReadyForInvoice } from "../_shared/tripInvoiceData.ts";

interface CustomerTripInvoiceRequest {
  trip_id?: string;
  action?: "download" | "view";
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return handleCORSPreflight();

  if (req.method !== "POST") {
    return errorResponse("Method not allowed", 405);
  }

  try {
    const authHeader = req.headers.get("Authorization");
    if (!authHeader) {
      return errorResponse("Unauthorized", 401);
    }

    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY")!;
    const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

    const userClient = createClient(supabaseUrl, supabaseAnonKey, {
      global: { headers: { Authorization: authHeader } },
    });

    const { data: authData, error: authError } = await userClient.auth.getUser();
    if (authError || !authData.user) {
      return errorResponse("Unauthorized", 401);
    }

    const body = (await req.json()) as CustomerTripInvoiceRequest;
    const tripId = body.trip_id?.trim();
    if (!tripId || !isValidUUID(tripId)) {
      return validationErrorResponse({ trip_id: "Valid trip_id is required" });
    }

    const action = body.action === "view" ? "view" : "download";

    const { data: trip, error: tripError } = await userClient
      .from("trips")
      .select("id, status, passenger_id, payment_method, payment_status")
      .eq("id", tripId)
      .maybeSingle();

    if (tripError || !trip) {
      return errorResponse("Trip not found", 404);
    }

    const { data: customerRow } = await userClient
      .from("customers")
      .select("id, user_id")
      .eq("user_id", authData.user.id)
      .maybeSingle();

    const isPassenger =
      trip.passenger_id === authData.user.id
      || (customerRow?.id && trip.passenger_id === customerRow.id);

    if (!isPassenger) {
      return errorResponse("Forbidden", 403);
    }

    if (!isTripReadyForInvoice(trip)) {
      return errorResponse("Receipt is not available for this trip yet", 400);
    }

    const serviceClient = createClient(supabaseUrl, supabaseServiceKey);
    const result = await handleTripInvoiceAction(serviceClient, tripId, action);

    if (!result.success) {
      return errorResponse(result.error ?? "Could not load receipt", 400);
    }

    return successResponse({
      success: true,
      trip_id: tripId,
      pdf_url: result.pdf_url ?? result.pdfUrl ?? null,
      invoice_no: result.invoice_no ?? result.invoiceNo ?? null,
      message: "Receipt ready",
    });
  } catch (error) {
    console.error("[customer-trip-invoice] unexpected error", error);
    return errorResponse("Internal server error", 500);
  }
});
