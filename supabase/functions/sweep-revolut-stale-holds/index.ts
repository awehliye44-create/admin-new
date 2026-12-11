/**
 * sweep-revolut-stale-holds
 *
 * Fallback reconciliation safety net (cron every 5 min via public.sweep_revolut_stale_holds).
 * Re-runs the canonical terminal disposition resolver for unresolved terminal holds.
 *
 * Detects:
 * - Terminal non-completed still AUTHORISED
 * - Provider CANCELLED / COMPLETED with local AUTHORISED drift (via disposer retrieve)
 * - Pending disposition beyond grace (metadata.terminal_disposition_pending)
 * - Fee capture incomplete (local capture missing after provider COMPLETED)
 * - Completed + AUTHORISED / capture_failed (retry finalize — never void the fare hold)
 *
 * Dispose excludes completed / rematch / active / in-progress (started_at set).
 * Supports dry_run and bounded batches.
 */
import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { assertCronOrServiceRoleAuth } from "../_shared/cronEdgeAuth.ts";
import { disposeTerminalTripPayment } from "../_shared/terminalTripPaymentDisposition.ts";
import {
  releaseHoldForPaymentSession,
  sessionAgeMs,
  TRIPLESS_AUTHORISED_HOLD_SWEEP_MIN_AGE_MS,
} from "../_shared/holdReleaseSSOT.ts";
import { applyCanonicalSettlementAfterCapture } from "../_shared/applyCanonicalSettlementAfterCapture.ts";
import { sweepRecoverMissingTripEarningNet } from "../_shared/missingTripEarningNetRecoverySSOT.ts";
import { sweepRecoverTerminalFeeMissingTen } from "./lib/terminalFeeMissingTenRecoverySSOT.ts";
import { invokeFinalizeTripCapture } from "../_shared/invokeFinalizeTripCapture.ts";
import { getRevolutMerchantConfig, retrieveRevolutOrder } from "../_shared/revolutOrders.ts";
import { stampProviderCancelledPreauthSession } from "../_shared/stampProviderCancelledPreauthSSOT.ts";
import { extractConfirmedCaptureAmountPence } from "../_shared/paymentHoldProviderTerminalPure.ts";
import { transitionPaymentSession } from "../_shared/paymentSessionTransitionFacade.ts";
import { buildSweepCompletedHealPatch } from "../_shared/sweepCompletedHealProjectionSSOT.ts";
import { reclaimExpiredPaymentSessionFinancialLock } from "../_shared/paymentSessionFinancialLockSSOT.ts";
import { reconcilePendingIncrementAuthorisationsFromProvider } from "../_shared/reconcilePendingIncrementAuthorisationSSOT.ts";
import { sweepPlatformCollectedFinancialIntegrity } from "./lib/platformCollectedFinancialIntegrityRecoverySSOT.ts";
import { reconcileIncrementOperationsToCoverConfirmed } from "../_shared/reconcileFinancialOperationFromEvidenceSSOT.ts";
import { reconcileAuthorisationProjectionsBatch } from "./lib/reconcileAuthorisationProjectionSSOT.ts";
import { recoverMissingTripEarningPendingBatch } from "../_shared/missingTripEarningPendingRecoverySSOT.ts";
import { reconcileConfirmedCapturePaymentStatus } from "./lib/reconcileConfirmedCapturePaymentStatusSSOT.ts";
import { recoverPostCaptureLedgerIntegrityBatch } from "./lib/postCaptureLedgerIntegrityRecoverySSOT.ts";
import { reconcileStaleCaptureOperationsBatch } from "./lib/reconcileStaleCaptureOperationsSSOT.ts";
import {
  expiryFareOnlyTipPence,
  expiredUnclosedTipWindowForbidsTipCapture,
  isTipWindowOpen,
  recordedTipPenceAfterCapture,
  tipCollectedFromConfirmedCapture,
  tipWindowCloseAllowedAfterFinalize,
} from "../_shared/tripPaymentFinalised.ts";
import { computeCaptureAmount } from "../_shared/tripFareSSOT.ts";
import { planCaptureComposition } from "../_shared/captureCompositionSSOT.ts";
import { TIP_WINDOW_STATUS } from "../_shared/tipWindowConstants.ts";
import {
  buildSweepRetryStamp,
  decideSweepReconcileOnly,
  isAmbiguousFeeCaptureOutcome,
  isSweepDeferred,
  isSweepEscalated,
  isSweepResolvedOutcome,
  parseSweepRetryMeta,
  SWEEP_STAMP_RPC,
} from "./lib/sweepRetryBackoffSSOT.ts";
void planCaptureComposition;

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers":
    "authorization, x-client-info, apikey, content-type, x-onecab-cron-secret",
};

const TERMINAL = new Set([
  "cancelled",
  "canceled",
  "customer_cancelled",
  "driver_cancelled",
  "expired",
  "expired_no_driver",
  "no_show",
  "failed",
  "declined",
]);

/** Embedded trip filter — payment_sessions has two FKs with trips, the hint is mandatory (PGRST201). */
const TRIP_EMBED_INNER =
  "trips!payment_sessions_trip_id_fkey!inner(id, status, started_at, payment_status)";
const TERMINAL_TRIP_STATUSES = [...TERMINAL];

/** Pending disposition grace — after this, sweep retries and reports watchdog age. */
const PENDING_GRACE_MS = 5 * 60 * 1000;

/** Avoid racing an in-flight complete_trip → finalize invoke. */
const COMPLETED_AUTHORISED_RETRY_GRACE_MS = 90_000;

const COMPLETED_CAPTURE_RETRY_PAYMENT_STATUSES = new Set([
  "capture_failed",
  "authorized",
  "authorised",
  "capture_requested",
  "preauth_authorized",
  "preauth_authorised",
  "preauth_created",
  "preauth_updated",
  // #89E: local trip may be falsely stamped captured while Revolut remains AUTHORISED
  // (premature capture_amount + false already_captured). Still eligible for GET-first retry.
  "captured",
  // G9: force_complete / gate may stamp recovery_required — still GET-first reconcile.
  "recovery_required",
  "payment_recovery_required",
]);

serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { headers: cors });

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const auth = await assertCronOrServiceRoleAuth(req, body);
  if (!auth.ok) return auth.response;

  const dryRun = body.dry_run === true;
  const limit = Math.min(50, Math.max(1, Number(body.limit ?? 20)));

  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  const nowMs = Date.now();
  const nowIsoForSweep = new Date(nowMs).toISOString();
  // P6 M1: terminal-trip + backoff filters live in SQL so the oldest AUTHORISED rows
  // that are NOT eligible (active / in-progress trips, deferred retries) cannot
  // starve the limit window. sweep_next_at is always written as toISOString (UTC, ms).
  const { data: sessions, error } = await supabase
    .from("payment_sessions")
    .select(
      `id, trip_id, provider_order_id, authorised_amount_pence, total_authorised_amount_pence, captured_amount_pence, provider_state, created_at, metadata, currency, ${TRIP_EMBED_INNER}`,
    )
    .eq("purpose", "RIDE_BOOKING")
    .in("provider_state", ["AUTHORISED", "AUTHORIZED"])
    .not("provider_order_id", "is", null)
    .not("trip_id", "is", null)
    .in("trips.status", TERMINAL_TRIP_STATUSES)
    .or(`metadata->>sweep_next_at.is.null,metadata->>sweep_next_at.lte.${nowIsoForSweep}`)
    .order("created_at", { ascending: true })
    .limit(limit);

  if (error) {
    return new Response(JSON.stringify({ success: false, error: error.message }), {
      status: 500,
      headers: { ...cors, "Content-Type": "application/json" },
    });
  }

  type EmbeddedTrip = { id: string; status: string; started_at: string | null };
  const sessionRows = (sessions ?? []) as Array<Record<string, unknown>>;
  const tripById = new Map<string, EmbeddedTrip>();
  for (const s of sessionRows) {
    const t = s.trips as EmbeddedTrip | EmbeddedTrip[] | null | undefined;
    const one = Array.isArray(t) ? t[0] : t;
    if (one?.id) tripById.set(String(one.id), one);
  }

  const stampSweepRetry = async (
    sessionId: string,
    meta: unknown,
    outcome: string,
    captureAmbiguous: boolean,
  ) => {
    if (dryRun) return;
    const prior = parseSweepRetryMeta(meta);
    const stamp = buildSweepRetryStamp({
      priorAttempts: prior.attempts,
      nowMs: Date.now(),
      outcome,
      captureAmbiguous,
    });
    const { error: stampErr } = await supabase.rpc(SWEEP_STAMP_RPC, {
      p_session_id: sessionId,
      p_attempts: stamp.attempts,
      p_next_at: stamp.nextAtIso,
      p_last_outcome: stamp.outcome,
      p_capture_ambiguous: stamp.captureAmbiguous,
    });
    if (stampErr) {
      console.error("[sweep-revolut-stale-holds] sweep retry stamp failed", stampErr.message);
    }
  };

  // Defence in depth: SQL already excludes deferred rows and non-terminal / completed trips.
  // A completed trip must never reach the disposer (it would void a live fare hold).
  const candidates = sessionRows.filter((s) => {
    if (isSweepDeferred(s.metadata, nowMs)) return false;
    const trip = tripById.get(s.trip_id as string);
    const status = String(trip?.status ?? "").toLowerCase();
    if (status === "completed") return false;
    if (trip && !TERMINAL.has(status)) return false;
    return true;
  });

  const results: Array<Record<string, unknown>> = [];
  const watchdog: Array<Record<string, unknown>> = [];

  for (const row of candidates) {
    const tripId = row.trip_id as string;
    const trip = tripById.get(tripId);
    const meta = (row.metadata && typeof row.metadata === "object")
      ? row.metadata as Record<string, unknown>
      : {};
    const pendingAt = typeof meta.terminal_disposition_pending_at === "string"
      ? Date.parse(meta.terminal_disposition_pending_at)
      : NaN;
    const ageMs = nowMs - new Date(String(row.created_at)).getTime();
    // #111: disposition stamps `terminal_disposition_in_progress`; older watchdog
    // only read `terminal_disposition_pending` and never fired for stuck no-shows.
    const pendingStale = (
      meta.terminal_disposition_pending === true ||
      meta.terminal_disposition_in_progress === true
    ) &&
      Number.isFinite(pendingAt) &&
      (nowMs - pendingAt) > PENDING_GRACE_MS;

    if (dryRun) {
      results.push({
        trip_id: tripId,
        trip_status: trip?.status ?? null,
        dry_run: true,
        action: "would_dispose",
        auth_pence: row.authorised_amount_pence,
        order_mask: String(row.provider_order_id).slice(0, 8) + "…",
        pending_stale: pendingStale,
      });
      continue;
    }

    const sessionId = String(row.id);
    const retryMeta = parseSweepRetryMeta(row.metadata);
    try {
      // P6 M1: a row whose last attempt left an ambiguous fee capture is RECONCILE-ONLY.
      // GET the order; the disposer (which may POST a capture) is not called while the
      // provider order is still open — never a blind POST.
      if (retryMeta.captureAmbiguous) {
        let providerState: string | null = null;
        try {
          const { secretKey, environment } = getRevolutMerchantConfig();
          const order = await retrieveRevolutOrder(
            environment,
            secretKey,
            String(row.provider_order_id),
          );
          providerState = String(order.state ?? "").toUpperCase() || null;
        } catch (getErr) {
          results.push({
            trip_id: tripId,
            action: "reconcile_only_get_failed",
            message: getErr instanceof Error ? getErr.message : String(getErr),
            capture_posts: 0,
          });
          await stampSweepRetry(sessionId, row.metadata, "RECONCILE_ONLY_GET_FAILED", true);
          continue;
        }
        const gate = decideSweepReconcileOnly({
          captureAmbiguous: true,
          attempts: retryMeta.attempts,
          providerState,
        });
        if (gate.action === "defer") {
          results.push({
            trip_id: tripId,
            action: "reconcile_only_provider_open",
            provider_state: providerState,
            capture_posts: 0,
            sweep_attempts: retryMeta.attempts,
          });
          await stampSweepRetry(sessionId, row.metadata, "RECONCILE_ONLY_PROVIDER_OPEN", true);
          if (isSweepEscalated(retryMeta.attempts + 1)) {
            watchdog.push({
              provider: "revolut",
              currency: row.currency ?? "GBP",
              amount_pence: row.authorised_amount_pence,
              oldest_age_ms: ageMs,
              trip_status: trip?.status ?? null,
              failure_reason: "reconcile_only_provider_open",
              sweep_escalated: true,
              trip_mask: tripId.slice(0, 8) + "…",
              order_mask: String(row.provider_order_id).slice(0, 8) + "…",
            });
          }
          continue;
        }
      }

      const result = await disposeTerminalTripPayment(supabase, {
        tripId,
        reason: "sweep_fallback",
      });
      results.push(result as unknown as Record<string, unknown>);

      if (!isSweepResolvedOutcome(result.outcome)) {
        await stampSweepRetry(
          sessionId,
          row.metadata,
          String(result.outcome),
          isAmbiguousFeeCaptureOutcome(result),
        );
      }

      if (
        result.outcome === "PROVIDER_PENDING_RECONCILIATION" ||
        result.outcome === "PROVIDER_FAILED" ||
        result.outcome === "LOCAL_RECONCILIATION_FAILED_AFTER_PROVIDER_SUCCESS" ||
        pendingStale
      ) {
        watchdog.push({
          provider: "revolut",
          currency: row.currency ?? "GBP",
          amount_pence: row.authorised_amount_pence,
          oldest_age_ms: ageMs,
          fee_category: result.decision?.disposition_reason ?? meta.terminal_disposition_reason ?? null,
          trip_status: trip?.status ?? null,
          failure_reason: result.message ?? result.outcome,
          sweep_escalated: isSweepEscalated(retryMeta.attempts + 1),
          trip_mask: tripId.slice(0, 8) + "…",
          order_mask: String(row.provider_order_id).slice(0, 8) + "…",
        });
      }
    } catch (e) {
      results.push({
        trip_id: tripId,
        outcome: "PROVIDER_FAILED",
        message: e instanceof Error ? e.message : String(e),
      });
      // Unknown whether a capture reached the provider — keep the prior ambiguity flag.
      await stampSweepRetry(sessionId, row.metadata, "SWEEP_EXCEPTION", retryMeta.captureAmbiguous);
      watchdog.push({
        provider: "revolut",
        currency: row.currency ?? "GBP",
        amount_pence: row.authorised_amount_pence,
        oldest_age_ms: ageMs,
        trip_status: trip?.status ?? null,
        failure_reason: e instanceof Error ? e.message : String(e),
        trip_mask: tripId.slice(0, 8) + "…",
      });
    }
  }

  // Watchdog rollup by currency (never mix currencies).
  const byCurrency: Record<string, { count: number; amount_pence: number; oldest_age_ms: number }> = {};
  for (const w of watchdog) {
    const cur = String(w.currency ?? "GBP");
    const bucket = byCurrency[cur] ?? { count: 0, amount_pence: 0, oldest_age_ms: 0 };
    bucket.count += 1;
    bucket.amount_pence += Number(w.amount_pence ?? 0);
    bucket.oldest_age_ms = Math.max(bucket.oldest_age_ms, Number(w.oldest_age_ms ?? 0));
    byCurrency[cur] = bucket;
  }

  // EXISTING CODE REPAIRED — heal completed trips where Revolut is COMPLETED but
  // Payment Session is still trip_created / missing captured_amount (manual capture).
  const { data: completedDrift } = await supabase
    .from("payment_sessions")
    .select(
      `id, trip_id, provider_order_id, estimated_total_pence, authorised_amount_pence, total_authorised_amount_pence, captured_amount_pence, capture_confirmation_state, payment_resolution_status, recovery_required, refunded_amount_pence, provider_state, status, ${TRIP_EMBED_INNER}`,
    )
    .eq("purpose", "RIDE_BOOKING")
    .eq("provider_state", "COMPLETED")
    .not("provider_order_id", "is", null)
    .not("trip_id", "is", null)
    // P6 M1: only completed trips can be healed here — filter in SQL, not after the limit.
    .eq("trips.status", "completed")
    .neq("status", "captured")
    .is("captured_amount_pence", null)
    .order("created_at", { ascending: true })
    .limit(limit);

  const healResults: Array<Record<string, unknown>> = [];
  for (const row of completedDrift ?? []) {
    const tripId = String(row.trip_id);
    const { data: trip } = await supabase
      .from("trips")
      .select("*")
      .eq("id", tripId)
      .maybeSingle();
    if (!trip || String(trip.status ?? "").toLowerCase() !== "completed") continue;
    if (isTipWindowOpen(trip, Date.now())) {
      healResults.push({
        trip_id: tripId,
        skipped: true,
        reason: "tip_window_open",
      });
      continue;
    }

    if (dryRun) {
      healResults.push({ trip_id: tripId, dry_run: true, action: "would_heal_completed_capture" });
      continue;
    }

    try {
      const { secretKey, environment } = getRevolutMerchantConfig();
      const order = await retrieveRevolutOrder(environment, secretKey, String(row.provider_order_id));
      const state = String(order.state ?? "").toUpperCase();
      if (state !== "COMPLETED") {
        healResults.push({ trip_id: tripId, skipped: true, provider_state: state });
        continue;
      }
      // Confirmed capture only. A hold (authorised_amount / unused buffer) is not
      // a capture — using it here stamps fare+buffer as collected and can credit
      // DRIVER_TIP_CREDIT for a tip the card never paid.
      const confirmedCapture = extractConfirmedCaptureAmountPence(
        order as unknown as Record<string, unknown>,
        state,
      );
      if (confirmedCapture == null || confirmedCapture <= 0) {
        healResults.push({
          trip_id: tripId,
          skipped: true,
          reason: "completed_capture_amount_unresolved",
        });
        continue;
      }
      const amountMinor = confirmedCapture;
      const nowIso = new Date().toISOString();
      const requestedTip = expiredUnclosedTipWindowForbidsTipCapture(trip)
        ? expiryFareOnlyTipPence(trip.tip_pence ?? trip.tip_amount_pence)
        : Math.max(0, Math.round(Number(trip.tip_pence ?? trip.tip_amount_pence ?? 0)));
      const payablePence = computeCaptureAmount(
        trip as never,
        "completed",
        requestedTip,
      ).capture_amount_pence;
      const { count: openReceivableCount } = await supabase
        .from("customer_receivables")
        .select("id", { count: "exact", head: true })
        .eq("source_trip_id", tripId)
        .gt("outstanding_amount_pence", 0)
        .not("status", "in", "(settled,paid,waived,cancelled)");
      const healProjection = buildSweepCompletedHealPatch({
        confirmedCapturePence: amountMinor,
        payablePence: payablePence > 0
          ? payablePence
          : (row.estimated_total_pence != null ? Number(row.estimated_total_pence) : null),
        existingStatus: row.status ?? null,
        existingProviderState: row.provider_state ?? null,
        existingResolutionStatus:
          (row as { payment_resolution_status?: string | null }).payment_resolution_status ?? null,
        existingCaptureConfirmationState:
          (row as { capture_confirmation_state?: string | null }).capture_confirmation_state ?? null,
        refundedAmountPence:
          (row as { refunded_amount_pence?: number | null }).refunded_amount_pence ?? null,
        hasOpenReceivable: (openReceivableCount ?? 0) > 0,
        existingRecoveryRequired:
          Boolean((row as { recovery_required?: boolean | null }).recovery_required),
        nowIso,
      });
      await transitionPaymentSession(supabase, {
        sessionId: row.id,
        patch: healProjection.patch,
        source: "sweep",
      });
      await supabase.from("trips").update({
        payment_status: "captured",
        capture_amount_pence: amountMinor > 0 ? amountMinor : trip.capture_amount_pence,
        provider_charge_id: row.provider_order_id,
        updated_at: nowIso,
      }).eq("id", tripId);
      const coveredTip = tipCollectedFromConfirmedCapture({
        captureAmountPence: amountMinor,
        farePlusTipPence: payablePence,
        requestedTipPence: requestedTip,
      });
      if (coveredTip.tipShortfallPence > 0) {
        await supabase.from("trips").update({
          tip_amount_pence: coveredTip.tipCollectedPence,
          tip_pence: coveredTip.tipCollectedPence,
          updated_at: nowIso,
        }).eq("id", tripId);
      }
      if (trip.driver_id) {
        await applyCanonicalSettlementAfterCapture({
          supabase,
          tripId,
          trip: {
            ...(trip as Record<string, unknown>),
            tip_pence: coveredTip.tipCollectedPence,
            tip_amount_pence: coveredTip.tipCollectedPence,
          },
          captureAmountPence: amountMinor,
          tipPence: coveredTip.tipCollectedPence,
          mode: "recovery",
          // Incomplete settlement heal — not FR historical browse.
          activatedAtMs: 0,
        });
      }
      healResults.push({ trip_id: tripId, outcome: "HEALED_COMPLETED_CAPTURE", amount_pence: amountMinor });
    } catch (e) {
      healResults.push({
        trip_id: tripId,
        outcome: "HEAL_FAILED",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // Captured locally but provider_state still AUTHORISED — 010 retry leftover.
  // Snapshot only. Never void or recapture.
  const { data: capturedAuthorisedDrift } = await supabase
    .from("payment_sessions")
    .select(
      `id, trip_id, provider_state, status, captured_amount_pence, ${TRIP_EMBED_INNER}`,
    )
    .eq("purpose", "RIDE_BOOKING")
    .in("provider_state", ["AUTHORISED", "AUTHORIZED"])
    .eq("status", "captured")
    .gt("captured_amount_pence", 0)
    .not("trip_id", "is", null)
    // P6 M1: eligible trips only (completed + payment_status captured) — in SQL.
    .eq("trips.status", "completed")
    .eq("trips.payment_status", "captured")
    .order("created_at", { ascending: true })
    .limit(limit);

  for (const row of capturedAuthorisedDrift ?? []) {
    const tripId = String(row.trip_id);
    const { data: trip } = await supabase
      .from("trips")
      .select("id, status, payment_status")
      .eq("id", tripId)
      .maybeSingle();
    if (!trip || String(trip.status ?? "").toLowerCase() !== "completed") continue;
    if (String(trip.payment_status ?? "").toLowerCase() !== "captured") continue;
    if (dryRun) {
      healResults.push({
        trip_id: tripId,
        dry_run: true,
        action: "would_heal_captured_authorised_snapshot",
      });
      continue;
    }
    const nowIso = new Date().toISOString();
    const snapResult = await transitionPaymentSession(supabase, {
      sessionId: row.id,
      patch: {
        provider_state: "COMPLETED",
        provider_state_verified_at: nowIso,
        provider_state_verified_by: "sweep_captured_authorised_snapshot",
        updated_at: nowIso,
      },
      source: "sweep",
    });
    healResults.push({
      trip_id: tripId,
      action: "heal_captured_authorised_snapshot",
      ok: snapResult.ok,
      error: snapResult.ok ? null : (snapResult.error ?? null),
    });
  }

  // Completed + AUTHORISED + uncaptured — MK-260815-010 class.
  // Dispose excludes completed (must not void a live fare hold). Retry finalize.
  const { data: completedAuthorised } = await supabase
    .from("payment_sessions")
    .select(
      `id, trip_id, provider_order_id, captured_amount_pence, provider_state, status, metadata, ${TRIP_EMBED_INNER}`,
    )
    .eq("purpose", "RIDE_BOOKING")
    .in("provider_state", ["AUTHORISED", "AUTHORIZED"])
    .not("provider_order_id", "is", null)
    .not("trip_id", "is", null)
    .is("captured_amount_pence", null)
    // P6 M1: only completed trips + retry-due rows. Before this the oldest AUTHORISED
    // rows of active/in-progress trips filled the window and starved real retries.
    .eq("trips.status", "completed")
    .in("trips.payment_status", [...COMPLETED_CAPTURE_RETRY_PAYMENT_STATUSES])
    .lt("trips.completed_at", new Date(nowMs - COMPLETED_AUTHORISED_RETRY_GRACE_MS).toISOString())
    .or(`metadata->>sweep_next_at.is.null,metadata->>sweep_next_at.lte.${nowIsoForSweep}`)
    .order("created_at", { ascending: true })
    .limit(limit);

  const retryResults: Array<Record<string, unknown>> = [];
  const supabaseUrl = Deno.env.get("SUPABASE_URL")!;
  const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;

  for (const row of completedAuthorised ?? []) {
    const tripId = String(row.trip_id);
    const sessionId = String(row.id ?? "").trim();
    const { data: trip } = await supabase
      .from("trips")
      .select(
        "id, status, payment_status, payment_hold_status, completed_at, tip_window_expires_at, tip_window_closed_at, tip_window_status, tip_amount_pence, tip_pence",
      )
      .eq("id", tripId)
      .maybeSingle();
    if (!trip || String(trip.status ?? "").toLowerCase() !== "completed") continue;
    const pay = String(trip.payment_status ?? "").toLowerCase();
    if (!COMPLETED_CAPTURE_RETRY_PAYMENT_STATUSES.has(pay)) continue;
    // Tip-deferred trips must stay AUTHORISED until tip submit / skip / expiry.
    // Never fare-capture mid-window (defeats the 20-minute tip deferral).
    if (isTipWindowOpen(trip, nowMs)) {
      retryResults.push({
        trip_id: tripId,
        skipped: true,
        reason: "tip_window_open",
      });
      continue;
    }
    const completedAt = trip.completed_at ? Date.parse(String(trip.completed_at)) : NaN;
    if (!Number.isFinite(completedAt) || (nowMs - completedAt) < COMPLETED_AUTHORISED_RETRY_GRACE_MS) {
      retryResults.push({
        trip_id: tripId,
        skipped: true,
        reason: "completed_too_recent",
      });
      continue;
    }
    const falseLocalCaptured = pay === "captured" &&
      Math.round(Number(row.captured_amount_pence) || 0) <= 0;
    const expiredUnclosed = expiredUnclosedTipWindowForbidsTipCapture(trip, nowMs);
    if (dryRun) {
      retryResults.push({
        trip_id: tripId,
        dry_run: true,
        action: falseLocalCaptured
          ? "would_retry_false_local_captured_authorised"
          : expiredUnclosed
          ? "would_retry_completed_authorised_capture_fare_only"
          : "would_retry_completed_authorised_capture",
        tip_pence: expiredUnclosed
          ? expiryFareOnlyTipPence(trip.tip_amount_pence ?? trip.tip_pence)
          : Math.max(0, Math.round(Number(trip.tip_amount_pence ?? trip.tip_pence ?? 0) || 0)),
        payment_status: trip.payment_status,
        reclaim_stale_capturing: true,
      });
      continue;
    }
    if (sessionId) {
      const reclaim = await reclaimExpiredPaymentSessionFinancialLock(supabase, {
        paymentSessionId: sessionId,
        source: "sweep-revolut-stale-holds:completed_authorised_retry",
      });
      if (reclaim.reclaimed) {
        retryResults.push({
          trip_id: tripId,
          action: "reclaimed_stale_financial_lock",
          previous_state: reclaim.previousState,
          previous_owner: reclaim.previousOwner,
        });
      }
    }
    // #89E: undo false local captured so Admin/ops see capture_requested until provider confirms.
    if (falseLocalCaptured) {
      await supabase.from("trips").update({
        payment_status: "capture_requested",
        payment_hold_status: "capture_requested",
        updated_at: new Date(nowMs).toISOString(),
      }).eq("id", tripId);
    }
    const tipPence = expiredUnclosed
      ? expiryFareOnlyTipPence(trip.tip_amount_pence ?? trip.tip_pence)
      : Math.max(
        0,
        Math.round(Number(trip.tip_amount_pence ?? trip.tip_pence ?? 0) || 0),
      );
    if (expiredUnclosed) {
      await supabase.from("trips").update({
        tip_amount_pence: 0,
        tip_pence: 0,
        updated_at: new Date(nowMs).toISOString(),
      }).eq("id", tripId).is("tip_window_closed_at", null);
    }
    const rec = await invokeFinalizeTripCapture({
      supabaseUrl,
      serviceRoleKey,
      tripId,
      tipPence,
      source: falseLocalCaptured
        ? "sweep-revolut-stale-holds:false_local_captured_retry"
        : "sweep-revolut-stale-holds:completed_authorised_retry",
    });
    if (
      tipWindowCloseAllowedAfterFinalize(rec.body)
      && trip.tip_window_expires_at
      && !trip.tip_window_closed_at
    ) {
      const collected = expiredUnclosed
        ? expiryFareOnlyTipPence(rec.body?.tip_collected_pence)
        : (recordedTipPenceAfterCapture(rec.body?.tip_collected_pence) ?? 0);
      await supabase.from("trips").update({
        tip_amount_pence: collected,
        tip_pence: collected,
        tip_window_closed_at: new Date(nowMs).toISOString(),
        tip_window_status: TIP_WINDOW_STATUS.CLOSED,
        updated_at: new Date(nowMs).toISOString(),
      }).eq("id", tripId).is("tip_window_closed_at", null);
    }
    if (!(rec.ok && tipWindowCloseAllowedAfterFinalize(rec.body))) {
      // P6 M1: bounded exponential backoff so a permanently failing row cannot
      // monopolise the window. finalize-trip-and-capture stays GET-first/idempotent.
      await stampSweepRetry(
        sessionId,
        row.metadata,
        "FINALIZE_NOT_CONFIRMED",
        false,
      );
    }
    retryResults.push({
      trip_id: tripId,
      action: "retry_completed_authorised_capture",
      ok: rec.ok,
      error: rec.error ?? null,
      status: rec.body?.status ?? null,
      attempts: rec.attempts ?? null,
    });
  }

  // Trip-less AUTHORISED holds: create-trip never started (or failed before)
  // insert). The trip-scoped query above excludes these — they stay on the
  // customer's card until this path cancels the Revolut order.
  const { data: triplessSessions } = await supabase
    .from("payment_sessions")
    .select(
      "id, trip_id, provider_order_id, client_action_id, authorised_amount_pence, provider_state, status, created_at, authorised_at, released_at, captured_at, hold_release_state",
    )
    .in("provider_state", ["AUTHORISED", "AUTHORIZED"])
    .in("status", ["payment_authorised", "pending_payment", "payment_orphaned"])
    .is("trip_id", null)
    .not("provider_order_id", "is", null)
    .order("created_at", { ascending: true })
    .limit(limit);

  const { data: localOnlyStale } = await supabase
    .from("payment_sessions")
    .select("id, provider_state, status, created_at, authorised_at")
    .in("provider_state", ["AUTHORISED", "AUTHORIZED"])
    .in("status", ["payment_authorised", "pending_payment", "payment_orphaned"])
    .is("trip_id", null)
    .is("provider_order_id", null)
    .order("created_at", { ascending: true })
    .limit(limit);

  const orphanResults: Array<Record<string, unknown>> = [];
  for (const row of localOnlyStale ?? []) {
    const ageMs = sessionAgeMs(row as Record<string, unknown>);
    if (ageMs < TRIPLESS_AUTHORISED_HOLD_SWEEP_MIN_AGE_MS) continue;
    if (dryRun) {
      orphanResults.push({
        payment_session_id: row.id,
        dry_run: true,
        action: "would_close_local_only_stale",
        age_ms: ageMs,
      });
      continue;
    }
    const now = new Date().toISOString();
    const flipResult = await transitionPaymentSession(supabase, {
      sessionId: row.id,
      patch: {
        provider_state: "CANCELLED",
        provider_state_verified_at: now,
        provider_state_verified_by: "sweep_local_only_stale",
        updated_at: now,
      },
      source: "sweep",
    });
    if (!flipResult.ok) {
      orphanResults.push({ payment_session_id: row.id, outcome: "LOCAL_FLIP_FAILED", message: flipResult.error ?? "update_failed" });
      continue;
    }
    const closeResult = await transitionPaymentSession(supabase, {
      sessionId: row.id,
      patch: {
        status: "cancelled",
        hold_release_state: "released",
        released_at: now,
        hold_terminal_reason: "sweep_local_only_no_provider_order",
        failure_reason: "missing_provider_order_id",
        updated_at: now,
      },
      source: "sweep",
    });
    orphanResults.push({
      payment_session_id: row.id,
      action: "closed_local_only_stale",
      ok: closeResult.ok,
      error: closeResult.ok ? null : (closeResult.error ?? null),
      age_ms: ageMs,
    });
  }

  for (const row of triplessSessions ?? []) {
    const ageMs = sessionAgeMs(row as Record<string, unknown>);
    if (ageMs < TRIPLESS_AUTHORISED_HOLD_SWEEP_MIN_AGE_MS) {
      orphanResults.push({
        payment_session_id: row.id,
        skipped: true,
        reason: "authorised_too_recent",
        age_ms: ageMs,
      });
      continue;
    }
    if (dryRun) {
      orphanResults.push({
        payment_session_id: row.id,
        dry_run: true,
        action: "would_release_tripless_hold",
        auth_pence: row.authorised_amount_pence,
        order_mask: String(row.provider_order_id).slice(0, 8) + "…",
        age_ms: ageMs,
      });
      continue;
    }
    try {
      const release = await releaseHoldForPaymentSession(supabase, {
        providerOrderId: String(row.provider_order_id),
        clientActionId: (row.client_action_id as string | null) ?? null,
        terminalReason: "sweep_tripless_authorised_hold",
        source: "sweep-revolut-stale-holds",
        idempotencyKey: `sweep_tripless_${row.id}`,
        session: row as Record<string, unknown>,
      });
      orphanResults.push({
        payment_session_id: row.id,
        ...release,
        age_ms: ageMs,
      });
    } catch (e) {
      orphanResults.push({
        payment_session_id: row.id,
        outcome: "PROVIDER_FAILED",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }

  // BR2 — durable recovery for provider-cancelled create-preauth orphans with
  // incomplete local cancel/release stamps. Provider GET is authoritative.
  // Never mutates historical settled rows; never invents released amounts.
  const incompleteCancelStampResults: Array<Record<string, unknown>> = [];
  try {
    const { data: incompleteCancels } = await supabase
      .from("payment_sessions")
      .select(
        "id, trip_id, provider_order_id, client_action_id, provider_state, status, hold_release_state, hold_terminal_reason, metadata, created_at",
      )
      .in("provider_state", ["CANCELLED", "CANCELED"])
      .in("status", ["cancelled", "canceled", "failed", "pending_payment", "released"])
      .is("trip_id", null)
      .not("provider_order_id", "is", null)
      .is("hold_terminal_reason", null)
      .order("created_at", { ascending: true })
      .limit(Math.min(25, limit));

    let envForStamp: ReturnType<typeof getRevolutMerchantConfig> | null = null;
    try {
      envForStamp = getRevolutMerchantConfig();
    } catch {
      envForStamp = null;
    }

    for (const row of incompleteCancels ?? []) {
      const meta = row.metadata && typeof row.metadata === "object"
        ? (row.metadata as Record<string, unknown>)
        : {};
      if (
        meta.cancellation_class === "without_authorisation" ||
        meta.cancellation_class === "authorised_hold_release"
      ) {
        continue;
      }
      if (dryRun) {
        incompleteCancelStampResults.push({
          payment_session_id: row.id,
          dry_run: true,
          action: "would_stamp_provider_cancel",
        });
        continue;
      }
      let providerPayload: Record<string, unknown> | null = {
        state: String(row.provider_state ?? "CANCELLED"),
      };
      if (envForStamp?.secretKey && row.provider_order_id) {
        try {
          providerPayload = await retrieveRevolutOrder(
            envForStamp.environment,
            envForStamp.secretKey,
            String(row.provider_order_id),
          ) as unknown as Record<string, unknown>;
        } catch {
          /* use local provider_state only */
        }
      }
      const stamp = await stampProviderCancelledPreauthSession({
        supabase,
        sessionId: String(row.id),
        providerOrderId: String(row.provider_order_id),
        reason: "sweep_incomplete_cancel_stamp",
        evidenceSource: "sweep_revolut_stale_holds",
        providerPayload,
      });
      incompleteCancelStampResults.push({
        payment_session_id: row.id,
        applied: stamp.applied,
        skipped: stamp.skipped,
        cancellation_class: stamp.classification.cancellationClass,
        hold_terminal_reason: stamp.classification.holdTerminalReason,
      });
    }
  } catch (e) {
    console.error("[sweep-revolut-stale-holds] incomplete cancel stamp recovery failed", e);
  }

  // Provider-confirmed capture with incomplete driver settlement (missing TEN).
  // Durable retry — exactly-once via ledger insert / readback. No Revolut mutation.
  let missingTenRecovery: Awaited<ReturnType<typeof sweepRecoverMissingTripEarningNet>> = {
    scanned: 0,
    results: [],
  };
  try {
    missingTenRecovery = await sweepRecoverMissingTripEarningNet(supabase, {
      limit,
      dryRun,
    });
  } catch (tenSweepErr) {
    console.error("[sweep-revolut-stale-holds] missing TEN recovery failed", tenSweepErr);
  }

  // #111A — terminal-fee (no_show / fee cancel) capture missing TEN.
  // Completed-only missing-TEN sweep cannot heal these rows.
  let terminalFeeMissingTenRecovery: Awaited<
    ReturnType<typeof sweepRecoverTerminalFeeMissingTen>
  > = { scanned: 0, results: [] };
  try {
    terminalFeeMissingTenRecovery = await sweepRecoverTerminalFeeMissingTen(supabase, {
      limit: Math.min(15, limit),
      dryRun,
    });
    if (
      terminalFeeMissingTenRecovery.scanned > 0
      || terminalFeeMissingTenRecovery.results.length > 0
    ) {
      console.log("[sweep-revolut-stale-holds] terminal_fee_missing_ten_111a", {
        scanned: terminalFeeMissingTenRecovery.scanned,
        dry_run: dryRun,
        results: terminalFeeMissingTenRecovery.results.slice(0, 10),
      });
    }
  } catch (terminalFeeTenErr) {
    console.error(
      "[sweep-revolut-stale-holds] terminal fee missing TEN recovery failed",
      terminalFeeTenErr,
    );
  }

  // #98 / #93E: missing PENDING after completed PC card trips (pre-capture visibility).
  // Immediate eligibility — tip-window age is NOT a delay before recovery attempts.
  let missingPendingRecovery: Awaited<
    ReturnType<typeof recoverMissingTripEarningPendingBatch>
  > = { scanned: 0, results: [] };
  try {
    if (!dryRun) {
      missingPendingRecovery = await recoverMissingTripEarningPendingBatch(supabase, {
        limit: Math.min(15, limit),
      });
      const failedPending = missingPendingRecovery.results.filter((r) => r.status === "FAILED");
      const insertedPending = missingPendingRecovery.results.filter((r) => r.status === "INSERTED");
      if (failedPending.length > 0 || insertedPending.length > 0) {
        console.log("[sweep-revolut-stale-holds] missing_pending_recovery_98", {
          scanned: missingPendingRecovery.scanned,
          inserted: insertedPending.length,
          failed: failedPending.length,
          failed_rows: failedPending.slice(0, 10),
        });
      }
    }
  } catch (pendingSweepErr) {
    console.error("[sweep-revolut-stale-holds] missing PENDING recovery failed", pendingSweepErr);
  }

  // #108: trip payment_status left authorised after provider-confirmed capture.
  // Uses session + trip evidence already stored. No provider mutation.
  let capturePaymentStatusReconcile: {
    updated: number;
    trip_ids: string[];
    dry_run: boolean;
    error?: string;
  } = { updated: 0, trip_ids: [], dry_run: dryRun };
  try {
    capturePaymentStatusReconcile = await reconcileConfirmedCapturePaymentStatus(supabase, {
      limit: Math.min(25, limit),
      dryRun,
    });
    if (capturePaymentStatusReconcile.updated > 0 || capturePaymentStatusReconcile.trip_ids.length > 0) {
      console.log("[sweep-revolut-stale-holds] capture_payment_status_108", {
        updated: capturePaymentStatusReconcile.updated,
        dry_run: capturePaymentStatusReconcile.dry_run,
        trip_ids: capturePaymentStatusReconcile.trip_ids.slice(0, 10),
      });
    }
  } catch (captureStatusErr) {
    const message = captureStatusErr instanceof Error ? captureStatusErr.message : String(captureStatusErr);
    capturePaymentStatusReconcile = { updated: 0, trip_ids: [], dry_run: dryRun, error: message };
    console.error("[sweep-revolut-stale-holds] capture payment_status reconcile failed", message);
  }

  // #94A: TEN present but missing tip credit and/or PENDING RELEASE.
  let postCaptureLedgerIntegrity: Awaited<
    ReturnType<typeof recoverPostCaptureLedgerIntegrityBatch>
  > = { scanned: 0, results: [] };
  try {
    postCaptureLedgerIntegrity = await recoverPostCaptureLedgerIntegrityBatch(supabase, {
      limit: Math.min(15, limit),
      dryRun,
    });
  } catch (integrityErr) {
    console.error(
      "[sweep-revolut-stale-holds] post-capture ledger integrity recovery failed",
      integrityErr,
    );
  }

  // #94A G2: stale CAPTURE financial_operations — GET-only terminalise.
  let staleCaptureOpReconcile: Awaited<
    ReturnType<typeof reconcileStaleCaptureOperationsBatch>
  > = { scanned: 0, results: [] };
  try {
    let env: ReturnType<typeof getRevolutMerchantConfig> | null = null;
    try {
      env = getRevolutMerchantConfig();
    } catch {
      env = null;
    }
    if (env?.secretKey && env.environment) {
      staleCaptureOpReconcile = await reconcileStaleCaptureOperationsBatch(supabase, {
        limit: Math.min(15, limit),
        environment: env.environment,
        secretKey: env.secretKey,
        dryRun,
      });
    }
  } catch (captureOpErr) {
    console.error(
      "[sweep-revolut-stale-holds] stale CAPTURE op reconcile failed",
      captureOpErr,
    );
  }

  // #91A: PENDING PSA rows whose provider order already confirms coverage (or
  // terminal decline/fail). GET-only — no increment POST / capture / credit.
  const pendingIncrementReconcile: Array<Record<string, unknown>> = [];
  {
    const { data: pendingRows } = await supabase
      .from("payment_session_authorisations")
      .select(
        "id, payment_session_id, provider_order_id, requested_target_total_pence, status, created_at",
      )
      .eq("status", "ADDITIONAL_AUTHORISATION_PENDING")
      .not("provider_order_id", "is", null)
      .order("created_at", { ascending: true })
      .limit(limit);

    for (const row of pendingRows ?? []) {
      const sessionId = String(row.payment_session_id ?? "").trim();
      const orderId = String(row.provider_order_id ?? "").trim();
      const target = Math.round(Number(row.requested_target_total_pence) || 0);
      if (!sessionId || !orderId || target <= 0) continue;
      if (dryRun) {
        pendingIncrementReconcile.push({
          authorisation_id: row.id,
          payment_session_id: sessionId,
          provider_order_id: orderId,
          requested_target_total_pence: target,
          dry_run: true,
          action: "would_reconcile_pending_increment_from_provider",
        });
        continue;
      }
      try {
        const { secretKey, environment } = getRevolutMerchantConfig();
        const order = await retrieveRevolutOrder(
          environment,
          secretKey,
          orderId,
        );
        const rec = await reconcilePendingIncrementAuthorisationsFromProvider(supabase, {
          paymentSessionId: sessionId,
          providerOrderId: orderId,
          order,
          verifiedBy: "sweep-revolut-stale-holds:pending_increment_reconcile",
          requestedTargetTotalPence: target,
        });
        // #92H: PSA confirm must also resolve INCREMENT financial_operations (no POST).
        const { data: sessTrip } = await supabase
          .from("payment_sessions")
          .select("trip_id")
          .eq("id", sessionId)
          .maybeSingle();
        const tripId = String(sessTrip?.trip_id ?? "").trim();
        for (const r of rec.results) {
          if (
            tripId
            && (r.action === "confirmed" || r.action === "already_confirmed")
            && r.providerConfirmedTotalPence != null
            && r.requestedTargetTotalPence > 0
          ) {
            await reconcileIncrementOperationsToCoverConfirmed(supabase, {
              tripId,
              paymentSessionId: sessionId,
              providerOrderId: orderId,
              targetAmountPence: r.requestedTargetTotalPence,
              confirmedAmountPence: r.providerConfirmedTotalPence,
              reason: "sweep_pending_increment_reconcile",
            }).catch(() => undefined);
          }
        }
        pendingIncrementReconcile.push({
          authorisation_id: row.id,
          payment_session_id: sessionId,
          provider_order_id: orderId,
          results: rec.results,
        });
      } catch (e) {
        pendingIncrementReconcile.push({
          authorisation_id: row.id,
          action: "reconcile_failed",
          message: e instanceof Error ? e.message : String(e),
        });
      }
    }
  }

  // #92H: generic PC integrity recovery (snapshots / ops / coverage / abandoned TCR).
  // Evidence-only — never customer capture POST.
  let pcIntegrityRecovery: Awaited<
    ReturnType<typeof sweepPlatformCollectedFinancialIntegrity>
  > = { scanned: 0, results: [] };
  try {
    if (!dryRun) {
      pcIntegrityRecovery = await sweepPlatformCollectedFinancialIntegrity(supabase, {
        limit: Math.min(15, limit),
      });
    }
  } catch (e) {
    console.error("[sweep-revolut-stale-holds] pc integrity recovery failed", e);
  }

  // #103: advance stale total_authorised mirrors from PSA/provider; never rewrite original hold.
  let authProjectionReconcile: Awaited<
    ReturnType<typeof reconcileAuthorisationProjectionsBatch>
  > = { scanned: 0, results: [] };
  try {
    if (!dryRun) {
      let env: ReturnType<typeof getRevolutMerchantConfig> | null = null;
      try {
        env = getRevolutMerchantConfig();
      } catch {
        env = null;
      }
      authProjectionReconcile = await reconcileAuthorisationProjectionsBatch(supabase, {
        limit: Math.min(20, limit),
        environment: env?.environment ?? null,
        secretKey: env?.secretKey ?? null,
        lookbackHours: 48,
      });
    }
  } catch (e) {
    console.error("[sweep-revolut-stale-holds] auth projection reconcile failed", e);
  }

  // Visibility: AUTHORISED on terminal trips with NULL provider_order_id cannot be
  // disposed — never silently drop from monitoring (Aug-2026 smoke class + future gaps).
  let authorisedWithoutOrder: Array<Record<string, unknown>> = [];
  try {
    const { data: nullOrderRows } = await supabase
      .from("payment_sessions")
      .select(
        `id, trip_id, provider_state, status, authorised_amount_pence, currency, client_action_id, metadata, ${TRIP_EMBED_INNER}`,
      )
      .eq("purpose", "RIDE_BOOKING")
      .in("provider_state", ["AUTHORISED", "AUTHORIZED"])
      .is("provider_order_id", null)
      .in("trips.status", TERMINAL_TRIP_STATUSES)
      .limit(Math.min(25, limit));
    authorisedWithoutOrder = (nullOrderRows ?? []).map((row) => {
      const trip = row.trips as { id?: string; status?: string } | { id?: string; status?: string }[] | null;
      const one = Array.isArray(trip) ? trip[0] : trip;
      return {
        session_id: row.id,
        trip_id: row.trip_id,
        trip_status: one?.status ?? null,
        client_action_id: row.client_action_id ?? null,
        authorised_amount_pence: row.authorised_amount_pence,
        null_order_flag: Boolean(
          (row.metadata as Record<string, unknown> | null)
            ?.authorised_without_provider_order,
        ),
        action: "monitor_only_no_provider_order",
      };
    });
    for (const row of authorisedWithoutOrder) {
      watchdog.push({
        provider: "revolut",
        currency: "GBP",
        amount_pence: row.authorised_amount_pence,
        trip_status: row.trip_status,
        failure_reason: "authorised_without_provider_order",
        trip_mask: String(row.trip_id ?? "").slice(0, 8) + "…",
        order_mask: "null",
      });
    }
  } catch (nullOrderErr) {
    console.error(
      "[sweep-revolut-stale-holds] authorised_without_provider_order scan failed",
      nullOrderErr,
    );
  }

  return new Response(JSON.stringify({
    success: true,
    dry_run: dryRun,
    scanned_sessions: sessionRows.length,
    eligible: candidates.length,
    results,
    tripless_holds: orphanResults,
    incomplete_cancel_stamp_recovery_br2: incompleteCancelStampResults,
    completed_capture_heals: healResults,
    completed_authorised_retries: retryResults,
    missing_ten_recovery: missingTenRecovery,
    terminal_fee_missing_ten_recovery: terminalFeeMissingTenRecovery,
    missing_pending_recovery_98: missingPendingRecovery,
    capture_payment_status_108: capturePaymentStatusReconcile,
    post_capture_ledger_integrity_94a: postCaptureLedgerIntegrity,
    stale_capture_op_reconcile_94a: staleCaptureOpReconcile,
    pending_increment_reconcile: pendingIncrementReconcile,
    pc_integrity_recovery: pcIntegrityRecovery,
    auth_projection_reconcile_103: authProjectionReconcile,
    authorised_without_provider_order: authorisedWithoutOrder,
    watchdog: {
      unresolved_count: watchdog.length,
      by_currency: byCurrency,
      samples: watchdog.slice(0, 20),
    },
  }), {
    status: 200,
    headers: { ...cors, "Content-Type": "application/json" },
  });
});
