/**
 * Retry pending customer trip invoices after tip-window / webhook misses.
 *
 * Replaces the invoice-retry portion of retired sweep-stale-payment-intents.
 * Does not mutate payment intents and does not email.
 * Stores a missing invoice PDF only (`generate_only`).
 *
 * Body (optional): { dry_run?: boolean, limit?: number }
 */

import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import {
  canAutoSendCustomerInvoice,
  isTipWindowClosedForInvoice,
  isTripCompletedForCustomerInvoice,
} from "../_shared/tripInvoiceEligibility.ts";
import { invokeTripInvoiceProcess } from "../_shared/tripInvoiceTrigger.ts";
import { assertCronOrServiceRoleAuth } from "../_shared/cronEdgeAuth.ts";
import { isInvoiceBlockDue } from "../_shared/tripInvoiceBlockState.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const log = (step: string, details?: unknown) => {
  const d = details ? ` - ${JSON.stringify(details)}` : "";
  console.log(`[SWEEP-PENDING-TRIP-INVOICES] ${step}${d}`);
};

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response(null, { headers: corsHeaders });
  }

  const callerAuth = await assertCronOrServiceRoleAuth(req);
  if (!callerAuth.ok) return callerAuth.response;

  try {
    const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
    const supabase = createClient(supabaseUrl, serviceKey, {
      auth: { persistSession: false },
    });

    let body: Record<string, unknown> = {};
    try {
      body = await req.json();
    } catch {
      /* empty ok */
    }

    const dryRun = body.dry_run === true;
    const limit = Math.min(100, Math.max(1, Number(body.limit ?? 40)));

    const { data: candidates, error } = await supabase
      .from("trips")
      .select(
        "id, status, completed_at, payment_method, payment_status, payment_provider, provider_order_id, capture_amount_pence, invoice_email_sent, invoice_email_status, invoice_generated_at, invoice_pdf_url, tip_window_closed_at, tip_window_expires_at, tip_window_status, financial_outcome, invoice_payment_block_state, invoice_payment_block_next_check_at",
      )
      .eq("status", "completed")
      .eq("invoice_email_sent", false)
      .or(
        "invoice_email_status.is.null,invoice_email_status.eq.failed,invoice_email_status.eq.sending,invoice_email_status.eq.pending",
      )
      .not("completed_at", "is", null)
      // This sweep only stores the invoice PDF (generate_only) and never emails,
      // so a trip whose PDF already exists has nothing left for it to do.
      // Without this filter the oldest `limit` PDF-ready trips are re-invoked on
      // every tick and the rest of the backlog is never reached (2026-12-06).
      .is("invoice_generated_at", null)
      .is("invoice_pdf_url", null)
      // Non-payable certification trips are never invoiceable (2026-12-07).
      .or("financial_outcome.is.null,financial_outcome.neq.CERTIFICATION_NON_PAYABLE")
      // Payment-gate blocked trips: bounded revalidation only when due
      // (invoice_payment_block_next_check_at, 15 m → 1 h → 6 h → 24 h cap).
      .or(
        `invoice_payment_block_state.is.null,invoice_payment_block_next_check_at.is.null,invoice_payment_block_next_check_at.lte.${new Date().toISOString()}`,
      )
      .order("completed_at", { ascending: true })
      .limit(limit);

    if (error) throw new Error(error.message);

    // Never retry intentional skip — no valid customer email.
    const now = new Date();
    const eligible = (candidates ?? []).filter((row) => {
      const status = String(row.invoice_email_status ?? "").toLowerCase();
      if (status === "skipped_no_valid_email") return false;
      if (row.financial_outcome === "CERTIFICATION_NON_PAYABLE") return false;
      // Defence in depth for the SQL-side due filter above.
      return isInvoiceBlockDue(row, now);
    });

    log("Candidates", { queried: candidates?.length ?? 0, eligible: eligible.length, dryRun });

    const results: Array<Record<string, unknown>> = [];
    let invoked = 0;

    for (const trip of eligible) {
      const tripId = trip.id as string;
      const pdfReady = Boolean(trip.invoice_generated_at || trip.invoice_pdf_url);
      const autoGate = canAutoSendCustomerInvoice(trip);
      // PDF fallback when email auto is blocked but trip is terminal + tip closed.
      const pdfFallback =
        !pdfReady &&
        !autoGate.ok &&
        isTripCompletedForCustomerInvoice(trip) &&
        isTipWindowClosedForInvoice(trip) &&
        autoGate.reason !== "already_sent" &&
        autoGate.reason !== "trip_still_active";

      if (dryRun) {
        results.push({
          trip_id: tripId,
          action: autoGate.ok || pdfFallback ? "would_generate_only" : "would_skip",
          reason: autoGate.reason ?? null,
        });
        continue;
      }

      if (autoGate.ok) {
        // Eligible to store the invoice PDF. Never email from this sweep.
        await invokeTripInvoiceProcess(supabaseUrl, serviceKey, tripId, "generate_only");
        invoked++;
        results.push({ trip_id: tripId, action: "generate_only" });
        continue;
      }

      if (pdfFallback) {
        await invokeTripInvoiceProcess(supabaseUrl, serviceKey, tripId, "generate_only");
        invoked++;
        results.push({
          trip_id: tripId,
          action: "generate_only",
          reason: autoGate.reason ?? "pdf_fallback",
        });
        continue;
      }

      results.push({ trip_id: tripId, action: "skipped", reason: autoGate.reason ?? "not_eligible" });
    }

    return new Response(
      JSON.stringify({
        success: true,
        scanned: candidates?.length ?? 0,
        eligible: eligible.length,
        invoked,
        dry_run: dryRun,
        results,
      }),
      { headers: { ...corsHeaders, "Content-Type": "application/json" }, status: 200 },
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log("ERROR", { message: msg });
    return new Response(JSON.stringify({ error: msg }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
      status: 500,
    });
  }
});
