import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { resolveConfirmRevolutMaxWaitMs } from "./lib/confirmRevolutPaymentWaitSSOT.ts";
import { resolveRevolutMerchantContext } from "../_shared/revolutMerchantContext.ts";
import { finalizeRevolutTokenCapture } from "../_shared/revolutSavedCardWalletLink.ts";
import {
  isRevolutAuthorisedState,
  isRevolutInFlightState,
  markRevolutAuthLedgerFailed,
  verifyRevolutOrderConfirmedForBooking,
} from "../_shared/revolutPaymentConfirmation.ts";
import { markPaymentSessionAuthorised, markCardSetupOrphaned } from "../_shared/paymentSessionSSOT.ts";
import {
  extractCaptureDeadlineFromRevolutOrder,
  persistCaptureDeadlineFromOrder,
} from "../_shared/captureDeadlinePersistenceSSOT.ts";
import { listRevolutOrderPayments, retrieveRevolutOrder } from "../_shared/revolutOrders.ts";
import { applySavedCardOrderReconcile } from "../_shared/applySavedCardOrderReconcile.ts";
import { mapSavedCardProviderOrderToReconcileState } from "../_shared/savedCardPaymentReconcileSSOT.ts";
import { serveWithEdgeTiming } from "../_shared/edgeFunctionTiming.ts";

declare const EdgeRuntime: { waitUntil: (promise: Promise<unknown>) => void };

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};

const FAILED_STATES = new Set(["FAILED", "CANCELLED", "REFUNDED"]);

/**
 * Payment history may be marked failed only for an order the signed-in caller owns.
 * The booking id is taken from the owned record, never from the request.
 */
async function resolveOwnedLedgerTarget(
  // deno-lint-ignore no-explicit-any
  supabase: any,
  userId: string,
  orderId: string,
  order: { metadata?: Record<string, string | undefined> | null } | null | undefined,
): Promise<{ owned: boolean; clientActionId: string | null }> {
  const { data: session } = await supabase
    .from("payment_sessions")
    .select("user_id, client_action_id")
    .eq("provider_order_id", orderId)
    .maybeSingle();
  if (session) {
    return String(session.user_id ?? "") === userId
      ? { owned: true, clientActionId: (session.client_action_id as string | null) ?? null }
      : { owned: false, clientActionId: null };
  }
  if (order?.metadata?.customer_user_id === userId) {
    return { owned: true, clientActionId: order.metadata.client_action_id ?? null };
  }
  return { owned: false, clientActionId: null };
}

serveWithEdgeTiming("confirm-revolut-payment", corsHeaders, async (req, stages) => {
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const supabaseServiceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const supabaseAnonKey = Deno.env.get("SUPABASE_ANON_KEY");
  stages?.mark("edge_receive");

  if (!supabaseAnonKey) {
    return json({ error: "SUPABASE_ANON_KEY not set" }, 500);
  }

  const supabase = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { persistSession: false },
  });

  const authHeader = req.headers.get("Authorization");
  if (!authHeader) return json({ error: "Unauthorized" }, 401);

  // Auth claims ∥ body parse — independent; merchant resolve starts after both.
  const anonClient = createClient(supabaseUrl, supabaseAnonKey, {
    global: { headers: { Authorization: authHeader } },
    auth: { persistSession: false },
  });
  const token = authHeader.replace("Bearer ", "");
  const [claimsResult, bodyRaw] = await Promise.all([
    anonClient.auth.getClaims(token),
    req.json().catch(() => ({})),
  ]);
  stages?.mark("auth_body_end");
  const { data: claimsData, error: claimsError } = claimsResult;
  if (claimsError || !claimsData?.claims) return json({ error: "Unauthorized" }, 401);
  const userId = claimsData.claims.sub as string;

  const body = bodyRaw as {
    order_id?: string;
    payment_intent_id?: string;
    client_action_id?: string | null;
    provider_error_message?: string | null;
    provider_error_type?: string | null;
    expect_saved_card_token?: boolean;
    max_wait_ms?: number | null;
  };

  const orderId = String(body.order_id ?? body.payment_intent_id ?? "").trim();
  if (!orderId) return json({ error: "order_id is required" }, 400);

  try {
    const merchant = await resolveRevolutMerchantContext(supabase, "live");
    stages?.mark("merchant_ready");

    // Honour client max_wait_ms (Book sends 0 = one retrieve). Cap booking at 2s.
    // Revolut retrieve stays mandatory — never skip for latency.
    const wait = resolveConfirmRevolutMaxWaitMs(body);
    const confirmation = await verifyRevolutOrderConfirmedForBooking(
      supabase,
      merchant.environment,
      merchant.secretKey,
      orderId,
      {
        maxWaitMs: wait.maxWaitMs,
        pollIntervalMs: wait.pollIntervalMs,
      },
    );
    stages?.mark("provider_verify_end");

    if (confirmation.ok) {
      const order = confirmation.order;
      const orderCustomerUserId = order.metadata?.customer_user_id;
      if (orderCustomerUserId && orderCustomerUserId !== userId) {
        return json({ confirmed: false, failed: true, reason: "Payment does not belong to this user" }, 403);
      }
      const orderClientActionId = order.metadata?.client_action_id;
      if (
        body.client_action_id &&
        orderClientActionId &&
        orderClientActionId !== body.client_action_id
      ) {
        return json({ confirmed: false, failed: true, reason: "Payment does not belong to this booking" }, 403);
      }

      const platformPmId = order.metadata?.platform_payment_method_id ?? null;
      const isSaveCardPurpose = order.metadata?.purpose === "save_card";
      const saveCardEligible =
        isSaveCardPurpose
        || order.metadata?.save_card_eligible === "true"
        || body.expect_saved_card_token === true;
      if (saveCardEligible && !platformPmId) {
        console.warn("[confirm-revolut-payment] payment_method.setup_missing_platform_pm", {
          order_id: order.id,
          expect_saved_card_token: body.expect_saved_card_token === true,
          purpose: order.metadata?.purpose ?? null,
        });
      }

      // Booking holds: mark authorised + return immediately. Token capture must not
      // gate Finding (old poll ladder was ~82s). Post-commit / waitUntil finishes save.
      if (!isSaveCardPurpose) {
        const captureDeadline = extractCaptureDeadlineFromRevolutOrder(order);
        await markPaymentSessionAuthorised(supabase, {
          providerOrderId: order.id,
          clientActionId: body.client_action_id ?? order.metadata?.client_action_id ?? null,
          captureDeadline,
          captureDeadlineSource: "provider_retrieve",
        });
        // Persist via merge SSOT so a later empty webhook cannot clear a valid deadline.
        await persistCaptureDeadlineFromOrder(supabase, {
          order,
          clientActionId: body.client_action_id ?? order.metadata?.client_action_id ?? null,
          providerOrderId: order.id,
          source: "provider_retrieve",
        });
        if (saveCardEligible) {
          // Save-eligible booking: keep Finding unblocked, but use setup poll +
          // durable retry in waitUntil (booking ~0.85s was missing Revolut SPM id).
          const captureTask = finalizeRevolutTokenCapture(supabase, {
            environment: merchant.environment,
            secretKey: merchant.secretKey,
            orderId: order.id,
            userId,
            platformPaymentMethodId: platformPmId,
            orderMetadata: order.metadata ?? undefined,
            pollProfile: "setup",
            markFailedOnMiss: true,
          }).then((capture) => {
            if (capture.captured) {
              console.info("[confirm-revolut-payment] payment_method.provider_confirmed_deferred", {
                order_id: order.id,
                token_captured: true,
              });
            } else {
              console.warn("[confirm-revolut-payment] payment_method.capture_deferred_miss", {
                order_id: order.id,
                has_platform_pm: Boolean(platformPmId),
              });
            }
          }).catch((err) => {
            console.warn("[confirm-revolut-payment] payment_method.capture_deferred_error", {
              order_id: order.id,
              error: String(err),
            });
          });
          if (typeof EdgeRuntime !== "undefined" && EdgeRuntime.waitUntil) {
            EdgeRuntime.waitUntil(captureTask);
          } else {
            void captureTask;
          }
        }
        return json({
          confirmed: true,
          failed: false,
          state: order.state ?? "AUTHORISED",
          confirmed_via: confirmation.confirmed_via,
          order_id: order.id,
          token_captured: false,
          token_capture_deferred: saveCardEligible,
          tokenization_failed: false,
          provider_reference: null,
          platform_payment_method_id: platformPmId,
        });
      }

      const capture = await finalizeRevolutTokenCapture(supabase, {
        environment: merchant.environment,
        secretKey: merchant.secretKey,
        orderId: order.id,
        userId,
        platformPaymentMethodId: platformPmId,
        orderMetadata: order.metadata ?? undefined,
        pollProfile: "setup",
        markFailedOnMiss: body.expect_saved_card_token === true
          && Boolean(platformPmId),
      });
      if (capture.captured) {
        console.info("[confirm-revolut-payment] payment_method.provider_confirmed", {
          order_id: order.id,
          token_captured: true,
          platform_pm_suffix: capture.platformPaymentMethodId
            ? String(capture.platformPaymentMethodId).slice(-8)
            : null,
        });
      } else if (saveCardEligible) {
        console.warn("[confirm-revolut-payment] payment_method.capture_missed", {
          order_id: order.id,
          has_platform_pm: Boolean(platformPmId),
          tokenization_failed: capture.tokenizationFailed === true,
        });
      }

      await markPaymentSessionAuthorised(supabase, {
        providerOrderId: order.id,
        clientActionId: body.client_action_id ?? order.metadata?.client_action_id ?? null,
        captureDeadline: extractCaptureDeadlineFromRevolutOrder(order),
        captureDeadlineSource: "provider_retrieve",
      });
      await persistCaptureDeadlineFromOrder(supabase, {
        order,
        clientActionId: body.client_action_id ?? order.metadata?.client_action_id ?? null,
        providerOrderId: order.id,
        source: "provider_retrieve",
      });

      if (
        body.expect_saved_card_token === true
        && (capture.tokenizationFailed || !capture.captured)
      ) {
        await markCardSetupOrphaned(supabase, {
          providerOrderId: order.id,
          userId,
          clientActionId: body.client_action_id ?? order.metadata?.client_action_id ?? null,
          serviceAreaId: order.metadata?.service_area_id ?? null,
          failureReason: capture.tokenizationFailed
            ? "revolut_tokenization_failed"
            : "provider_token_not_persisted",
        });
      }

      return json({
        confirmed: true,
        failed: false,
        state: order.state ?? "AUTHORISED",
        confirmed_via: confirmation.confirmed_via,
        order_id: order.id,
        token_captured: capture.captured,
        tokenization_failed: capture.tokenizationFailed === true,
        provider_reference: capture.providerPaymentMethodId ?? null,
        platform_payment_method_id: capture.platformPaymentMethodId ?? platformPmId,
      });
    }

    const order = confirmation.order;
    const state = String(order?.state ?? "unknown").toUpperCase();

    // Payment-level failure can leave order PENDING — use shared mapper (classification G).
    if (order && (isRevolutInFlightState(state) || state === "PENDING" || FAILED_STATES.has(state))) {
      let orderWithPayments = order;
      if (!Array.isArray(order.payments) || order.payments.length === 0) {
        try {
          const payments = await listRevolutOrderPayments(
            merchant.environment,
            merchant.secretKey,
            orderId,
          );
          orderWithPayments = {
            ...order,
            payments: payments.map((p) => ({
              id: p.id,
              state: p.state,
              amount: p.amount,
              decline_reason: p.decline_reason,
              authentication_challenge: p.authentication_challenge,
            })),
          };
        } catch {
          /* keep order as-is */
        }
      }
      const mapping = mapSavedCardProviderOrderToReconcileState(orderWithPayments);
      if (mapping.terminal || mapping.client_state === "CUSTOMER_ACTION_REQUIRED") {
        const { data: sessionRow } = await supabase
          .from("payment_sessions")
          .select("*")
          .eq("provider_order_id", orderId)
          .maybeSingle();
        if (sessionRow && String(sessionRow.user_id ?? "") === userId) {
          const applied = await applySavedCardOrderReconcile({
            supabase,
            session: sessionRow as Record<string, unknown>,
            order: orderWithPayments,
            verifiedBy: "confirm",
          });
          if (mapping.terminal) {
            await markRevolutAuthLedgerFailed(supabase, {
              orderId,
              clientActionId: (sessionRow.client_action_id as string | null) ?? null,
              orderState: mapping.lifecycle_provider_state,
              providerErrorMessage: mapping.failure_reason ?? mapping.decline_reason,
              providerErrorType: mapping.decline_reason,
              source: "confirm-revolut-payment",
            }).catch(() => {});
            return json({
              confirmed: false,
              failed: true,
              in_flight: false,
              state: mapping.lifecycle_provider_state,
              client_state: mapping.client_state,
              reason: mapping.failure_reason ?? mapping.reason,
              payment_session_id: applied.session_id,
              preserve_saved_card: mapping.preserve_saved_card,
              retry_after_ms: applied.retry_after_ms,
              no_new_order: true,
            });
          }
          if (mapping.client_state === "CUSTOMER_ACTION_REQUIRED") {
            return json({
              confirmed: false,
              failed: false,
              in_flight: true,
              customer_action_required: true,
              state: "AUTHENTICATION_CHALLENGE",
              client_state: "CUSTOMER_ACTION_REQUIRED",
              authentication_acs_url: mapping.acs_url,
              payment_session_id: applied.session_id,
              no_new_order: true,
            });
          }
        } else if (mapping.terminal) {
          const target = await resolveOwnedLedgerTarget(supabase, userId, orderId, order);
          if (target.owned) {
            await markRevolutAuthLedgerFailed(supabase, {
              orderId,
              clientActionId: target.clientActionId,
              orderState: mapping.lifecycle_provider_state,
              providerErrorMessage: mapping.failure_reason ?? mapping.decline_reason,
              providerErrorType: mapping.decline_reason,
              source: "confirm-revolut-payment",
            }).catch(() => {});
          }
          return json({
            confirmed: false,
            failed: true,
            in_flight: false,
            state: mapping.lifecycle_provider_state,
            client_state: mapping.client_state,
            reason: mapping.failure_reason ?? mapping.reason,
            preserve_saved_card: mapping.preserve_saved_card,
            no_new_order: true,
          });
        }
      }
    }

    if (isRevolutInFlightState(state) || state === "PENDING") {
      return json({
        confirmed: false,
        failed: false,
        in_flight: true,
        state,
        client_state: "PAYMENT_PROCESSING",
        reason: confirmation.reason,
        no_new_order: true,
      });
    }

    if (FAILED_STATES.has(state)) {
      const target = await resolveOwnedLedgerTarget(supabase, userId, orderId, order);
      if (target.owned) {
        await markRevolutAuthLedgerFailed(supabase, {
          orderId,
          clientActionId: target.clientActionId,
          orderState: state,
          providerErrorMessage: body.provider_error_message ?? confirmation.reason,
          providerErrorType: body.provider_error_type,
          source: "confirm-revolut-payment",
        });
      }
      // Align with webhook: terminalize payment_sessions out of pending_payment.
      const { data: sessionRow } = await supabase
        .from("payment_sessions")
        .select("*")
        .eq("provider_order_id", orderId)
        .maybeSingle();
      if (sessionRow && String(sessionRow.user_id ?? "") === userId && order) {
        await applySavedCardOrderReconcile({
          supabase,
          session: sessionRow as Record<string, unknown>,
          order,
          verifiedBy: "confirm",
        });
      }
      console.info("[confirm-revolut-payment] REVOLUT_PAYMENT_DECLINED", {
        orderId,
        state,
        provider_error_type: body.provider_error_type ?? null,
        provider_error_message: body.provider_error_message ?? confirmation.reason ?? null,
      });
      return json({
        confirmed: false,
        failed: true,
        state,
        client_state: state === "CANCELLED" || state === "CANCELED" ? "CANCELLED" : "PAYMENT_FAILED",
        reason: confirmation.reason ?? `Payment not authorized. Status: ${state}`,
        no_new_order: true,
      });
    }

    // Last-chance API read — webhook may lag behind Revolut UI success screen.
    const fresh = await retrieveRevolutOrder(merchant.environment, merchant.secretKey, orderId).catch(() => null);
    const freshState = String(fresh?.state ?? state).toUpperCase();
    if (isRevolutAuthorisedState(freshState)) {
      const platformPmId = fresh?.metadata?.platform_payment_method_id ?? null;
      const isSaveCardPurpose = fresh?.metadata?.purpose === "save_card";
      const capture = fresh?.metadata
        ? await finalizeRevolutTokenCapture(supabase, {
          environment: merchant.environment,
          secretKey: merchant.secretKey,
          orderId,
          userId,
          platformPaymentMethodId: platformPmId,
          orderMetadata: fresh.metadata,
          pollProfile: isSaveCardPurpose
            || fresh.metadata?.save_card_eligible === "true"
            || body.expect_saved_card_token === true
            ? "setup"
            : "booking",
          // Inline request path: never block the response on the durable retry ladder.
          includeDurableRetry: false,
          markFailedOnMiss: isSaveCardPurpose
            && body.expect_saved_card_token === true
            && Boolean(platformPmId),
        })
        : { captured: false };
      await markPaymentSessionAuthorised(supabase, {
        providerOrderId: orderId,
        clientActionId: body.client_action_id ?? fresh?.metadata?.client_action_id ?? null,
        captureDeadline: extractCaptureDeadlineFromRevolutOrder(fresh),
        captureDeadlineSource: "provider_retrieve",
      });
      await persistCaptureDeadlineFromOrder(supabase, {
        order: fresh,
        clientActionId: body.client_action_id ?? fresh?.metadata?.client_action_id ?? null,
        providerOrderId: orderId,
        source: "provider_retrieve",
      });
      return json({
        confirmed: true,
        failed: false,
        state: freshState,
        confirmed_via: "api",
        order_id: orderId,
        token_captured: capture.captured,
        tokenization_failed: capture.tokenizationFailed === true,
        provider_reference: capture.providerPaymentMethodId ?? null,
        platform_payment_method_id: capture.platformPaymentMethodId ?? platformPmId,
      });
    }

    return json({
      confirmed: false,
      failed: FAILED_STATES.has(freshState),
      in_flight: isRevolutInFlightState(freshState) || freshState === "PENDING",
      state: freshState,
      reason: confirmation.reason ?? `Payment not authorized. Status: ${freshState}`,
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[confirm-revolut-payment] error", { orderId, message });
    return json({ confirmed: false, failed: false, in_flight: true, reason: message }, 503);
  }
});

function json(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}
