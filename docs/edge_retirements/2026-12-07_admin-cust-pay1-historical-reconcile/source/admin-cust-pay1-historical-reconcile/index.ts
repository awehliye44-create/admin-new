/**
 * #CUST-PAY-1 — Owner-approved one-shot historical reconcile for a stuck
 * AUTHORISED session whose Revolut order is already CANCELLED (no capture).
 *
 * Read-only merchant GET first. Local lifecycle stamp + trip terminalisation only.
 * Never calls cancel/capture/refund/ledger mutations against Revolut.
 *
 * POST { session_id, dry_run?: boolean }
 */
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { corsHeaders } from "../_shared/corsHeaders.ts";
import { retrieveRevolutOrder, getRevolutMerchantConfig } from "../_shared/revolutOrders.ts";
import { applyPaymentSessionWebhookLifecycleUpdate } from "../_shared/applyPaymentSessionWebhookLifecycleUpdate.ts";
import { stampProviderCancelledPreauthSession } from "../_shared/stampProviderCancelledPreauthSSOT.ts";
import { cancelTripForLostPaymentAuthorisation } from "../revolut-webhook/lib/lostPaymentAuthorisationTripSSOT.ts";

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
    const sessionId = typeof body?.session_id === "string" ? body.session_id.trim() : "";
    const dryRun = body?.dry_run === true;
    if (!sessionId) return json({ error: "missing_session_id" }, 400);

    const { data: session, error: sessErr } = await admin
      .from("payment_sessions")
      .select(
        "id, status, provider_state, provider_order_id, provider_capture_id, trip_id, purpose, captured_amount_pence, refunded_amount_pence, hold_release_state, financial_operation_state, authorised_amount_pence, metadata",
      )
      .eq("id", sessionId)
      .maybeSingle();
    if (sessErr || !session) return json({ error: "session_not_found" }, 404);

    const orderId = String(session.provider_order_id ?? "").trim();
    if (!orderId) return json({ error: "missing_provider_order_id" }, 400);

    const { secretKey, environment } = getRevolutMerchantConfig();
    const order = await retrieveRevolutOrder(environment, secretKey, orderId);
    const stateUpper = String(order.state ?? "").toUpperCase();
    const payments = Array.isArray((order as { payments?: unknown[] }).payments)
      ? (order as { payments: Array<Record<string, unknown>> }).payments
      : [];
    const capturedPence = payments.reduce((sum, p) => {
      const st = String(p?.state ?? p?.status ?? "").toUpperCase();
      if (st !== "CAPTURED" && st !== "COMPLETED") return sum;
      return sum + Number(p?.amount ?? p?.captured_amount ?? 0);
    }, 0);
    const orderCaptured = Number((order as { captured_amount?: number | null }).captured_amount ?? 0);

    if (!["CANCELLED", "CANCELED"].includes(stateUpper)) {
      return json({
        error: "provider_not_cancelled",
        provider_state: stateUpper,
        blocked: true,
      }, 409);
    }
    if (capturedPence > 0 || orderCaptured > 0 || Number(session.captured_amount_pence ?? 0) > 0) {
      return json({
        error: "capture_evidence_present",
        blocked: true,
        payments_captured_pence: capturedPence,
        order_captured_amount: orderCaptured,
      }, 409);
    }

    const tripId = session.trip_id ? String(session.trip_id) : null;
    let trip: Record<string, unknown> | null = null;
    if (tripId) {
      const { data: tripRow } = await admin
        .from("trips")
        .select(
          "id, trip_code, status, dispatch_status, payment_status, confirmed_driver_id, driver_id, broadcast_enabled, financial_model, payment_session_id, provider_order_id",
        )
        .eq("id", tripId)
        .maybeSingle();
      trip = tripRow as Record<string, unknown> | null;
    }

    if (trip?.confirmed_driver_id || trip?.driver_id) {
      return json({
        error: "driver_assigned",
        blocked: true,
        confirmed_driver_id: trip.confirmed_driver_id ?? null,
        driver_id: trip.driver_id ?? null,
      }, 409);
    }

    if (tripId) {
      const { data: newer } = await admin
        .from("payment_sessions")
        .select("id, status, provider_state, provider_order_id")
        .eq("trip_id", tripId)
        .eq("purpose", "RIDE_BOOKING")
        .neq("id", sessionId);
      const activeNewer = (newer ?? []).filter((r) => {
        const st = String(r.status ?? "").toLowerCase();
        const ps = String(r.provider_state ?? "").toUpperCase();
        if (["cancelled", "canceled", "failed", "released", "payment_orphaned"].includes(st)) {
          return false;
        }
        return ["AUTHORISED", "AUTHORIZED", "COMPLETED", "CAPTURED", "PENDING", "PROCESSING"].includes(ps)
          || ["payment_authorised", "pending_payment", "completed_pending_capture"].includes(st);
      });
      if (activeNewer.length > 0) {
        return json({ error: "newer_active_payment_attempt", blocked: true, newer: activeNewer }, 409);
      }
    }

    if (String(session.financial_operation_state ?? "").trim()) {
      return json({
        error: "pending_financial_operation",
        blocked: true,
        financial_operation_state: session.financial_operation_state,
      }, 409);
    }

    const evidence = {
      session_id: sessionId,
      provider_order_id: orderId,
      payment_id: payments[0]?.id ?? null,
      provider_state: stateUpper,
      payments_captured_pence: capturedPence,
      trip_id: tripId,
      trip_code: trip?.trip_code ?? null,
      trip_status: trip?.status ?? null,
      dry_run: dryRun,
    };

    if (dryRun) {
      return json({ ok: true, would_reconcile: true, evidence });
    }

    const nowIso = new Date().toISOString();
    const lifecycleResult = await applyPaymentSessionWebhookLifecycleUpdate({
      supabase: admin,
      context: {
        sessionId,
        tripId,
        providerOrderId: orderId,
        providerCaptureId: session.provider_capture_id,
        currentStatus: String(session.status ?? ""),
        financialOperationState: session.financial_operation_state,
        financialModel: trip?.financial_model as string | null | undefined,
        purpose: session.purpose,
        storedCapturedAmountPence: session.captured_amount_pence,
        refundedAmountPence: session.refunded_amount_pence,
        holdReleaseState: session.hold_release_state,
        storedProviderCaptureId: session.provider_capture_id,
        storedProviderOrderId: session.provider_order_id,
        priorProviderState: session.provider_state,
      },
      providerState: "CANCELLED",
      incomingCapturedAmountPence: null,
      providerEvidencePatch: {
        provider_state: "CANCELLED",
        provider_state_verified_at: nowIso,
        provider_state_verified_by: "cust_pay1_historical_reconcile",
        updated_at: nowIso,
      },
      statusAdvanceExtras: {
        failure_reason: "REVOLUT_CANCELLED",
      },
    });

    const stamp = await stampProviderCancelledPreauthSession({
      supabase: admin,
      sessionId,
      providerOrderId: orderId,
      reason: "cust_pay1_historical_reconcile",
      evidenceSource: "cust_pay1_historical_reconcile",
      providerPayload: {
        ...(order as unknown as Record<string, unknown>),
        state: "CANCELLED",
      },
      allowStatusAdvance: true,
    });

    let tripResult: Record<string, unknown> | null = null;
    if (tripId) {
      tripResult = await cancelTripForLostPaymentAuthorisation(admin, {
        tripId,
        providerOrderId: orderId,
        paymentSessionId: sessionId,
        source: "cust_pay1_historical_reconcile",
      }) as unknown as Record<string, unknown>;
    }

    await admin.from("admin_payment_audit").insert({
      action: "cust_pay1_historical_reconcile",
      provider: "revolut",
      provider_payment_id: orderId,
      trip_id: tripId,
      metadata: {
        session_id: sessionId,
        payment_id: payments[0]?.id ?? null,
        provider_state: stateUpper,
        lifecycle_decision: lifecycleResult.decision,
        lifecycle_reason: lifecycleResult.reason,
        stamp_applied: stamp.applied,
        stamp_skipped: stamp.skipped,
        hold_terminal_reason: stamp.classification.holdTerminalReason,
        trip_result: tripResult,
        note: "No Revolut cancel/capture/refund; merchant order already CANCELLED",
      },
    });

    const { data: sessionAfter } = await admin
      .from("payment_sessions")
      .select("id, status, provider_state, hold_release_state, hold_terminal_reason, failure_reason")
      .eq("id", sessionId)
      .maybeSingle();
    const { data: tripAfter } = tripId
      ? await admin
        .from("trips")
        .select("id, trip_code, status, dispatch_status, payment_status, broadcast_enabled, cancelled_at, cancellation_reason")
        .eq("id", tripId)
        .maybeSingle()
      : { data: null };

    return json({
      ok: true,
      evidence,
      lifecycle: {
        decision: lifecycleResult.decision,
        reason: lifecycleResult.reason,
        attempted_status: lifecycleResult.attempted_status,
        error: lifecycleResult.error_message ?? null,
      },
      stamp: {
        applied: stamp.applied,
        skipped: stamp.skipped,
        cancellation_class: stamp.classification.cancellationClass,
        hold_terminal_reason: stamp.classification.holdTerminalReason,
      },
      trip_result: tripResult,
      session_after: sessionAfter,
      trip_after: tripAfter,
    });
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
