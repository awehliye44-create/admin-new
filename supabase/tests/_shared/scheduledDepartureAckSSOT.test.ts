/**
 * Phase 5 departure acknowledgement SSOT tests (strict 45s).
 * Run: deno test --no-check --allow-read supabase/functions/_shared/scheduledDepartureAckSSOT.test.ts
 */
import {
  assertEquals,
  assert,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  canAcknowledgeDeparture,
  computeDepartureAckDeadlineMs,
  computeExclusivePresentationWindowExtension,
  isDepartureAckTimedOut,
  isSoftPresenceIneligibilityForDepartureAck,
  PHASE5_DEPARTURE_ACK_COUNTDOWN_SECONDS,
  PHASE5_PRESENTATION_HARD_CUSTOMER_BOUND_MS,
  PHASE5_PRESENTATION_MIN_RESPONSE_MS,
  resolveDepartureAckConfig,
} from "../../functions/_shared/scheduledDepartureAckSSOT.ts";
import { shouldRescueAwaitingActivation } from "../../functions/_shared/scheduledDepartureAckRescueGateSSOT.ts";
import {
  decideConfirmedScheduledActivation,
  resolveJitExecutionMode,
  SCHEDULED_JIT_ACTIVATION_DEFAULTS,
} from "../../functions/_shared/scheduledJitActivationSSOT.ts";
import { PHASE5_ACK_BOUNDARY } from "../../functions/scheduled-dispatch/lib/scheduledConfirmedActivationSSOT.ts";
import {
  SCHEDULED_ACTIVATION_EXCLUSIVE_REASON,
  resolveExclusiveActivationTimeoutDisposition,
  shouldHardExcludeOnExclusiveRescue,
  wasExclusiveActivationPresented,
} from "../../functions/_shared/scheduledActivationExclusiveSSOT.ts";

Deno.test("Phase 5 defaults fail-closed: departure_ack disabled until OTA rollout", () => {
  assertEquals(SCHEDULED_JIT_ACTIVATION_DEFAULTS.departureAckEnabled, false);
  assertEquals(
    resolveJitExecutionMode(SCHEDULED_JIT_ACTIVATION_DEFAULTS),
    "ack_nro",
  );
  assertEquals(
    resolveJitExecutionMode({
      autoActivateEnabled: true,
      departureAckEnabled: true,
    }),
    "departure_ack",
  );
  assertEquals(resolveDepartureAckConfig(null).enabled, false);
  assertEquals(resolveDepartureAckConfig({}).enabled, false);
});

Deno.test("strict 45s: ack at deadline rejected; timeout due at deadline", () => {
  const deadline = Date.parse("2026-11-12T19:35:45.000Z");
  assertEquals(
    canAcknowledgeDeparture({
      nowMs: deadline - 1,
      deadlineMs: deadline,
      ackStatus: "pending",
      graceSeconds: 10, // must be ignored
    }),
    true,
  );
  assertEquals(
    canAcknowledgeDeparture({
      nowMs: deadline,
      deadlineMs: deadline,
      ackStatus: "pending",
      graceSeconds: 10,
    }),
    false,
  );
  assertEquals(
    isDepartureAckTimedOut({
      nowMs: deadline,
      deadlineMs: deadline,
      graceSeconds: 10,
    }),
    true,
  );
  assertEquals(
    isDepartureAckTimedOut({
      nowMs: deadline - 1,
      deadlineMs: deadline,
    }),
    false,
  );
});

Deno.test("due deadline arms arm_ack with exactly 45s — not activate_now", () => {
  const pickup = Date.parse("2026-11-12T20:30:00.000Z");
  const nowMs = pickup - 14 * 60_000;
  const d = decideConfirmedScheduledActivation({
    nowMs,
    scheduledAtMs: pickup,
    jitDeadlineMs: pickup - 16 * 60_000,
    fixedFallbackDue: false,
    fixedFallbackActivationAtMs: pickup - 11 * 60_000,
    fixedFallbackKind: "local",
    intentionallyHeld: false,
    activeJourneyThreatensCommitment: false,
    availabilityClass: "offline",
    executionMode: "departure_ack",
    departureAckCountdownSeconds: 45,
  });
  assertEquals(d.action, "arm_ack");
  if (d.action === "arm_ack") {
    assertEquals(d.countdownSeconds, 45);
    assertEquals(d.phase5AckDeadlineAtMs, nowMs + 45_000);
  }
});

Deno.test("compatible active journey defers countdown", () => {
  const pickup = Date.parse("2026-11-12T20:30:00.000Z");
  const d = decideConfirmedScheduledActivation({
    nowMs: pickup - 40 * 60_000,
    scheduledAtMs: pickup,
    jitDeadlineMs: pickup - 45 * 60_000,
    fixedFallbackDue: false,
    fixedFallbackActivationAtMs: pickup - 11 * 60_000,
    fixedFallbackKind: "local",
    intentionallyHeld: false,
    activeJourneyThreatensCommitment: false,
    deferForCompatibleActiveJourney: true,
    availabilityClass: "on_active_journey",
    executionMode: "departure_ack",
  });
  assertEquals(d.action, "wait");
  if (d.action === "wait") {
    assertEquals(d.kind, "defer_compatible_active_journey");
  }
});

Deno.test("rescue gate: pending ack waits until exact deadline; grace ignored", () => {
  const deadline = Date.parse("2026-11-12T19:35:00.000Z");
  const mid = shouldRescueAwaitingActivation({
    nowMs: deadline - 1,
    ackStatus: "pending",
    ackDeadlineAt: new Date(deadline).toISOString(),
    graceSeconds: 10,
    hasOpenLiveOffer: false,
  });
  assertEquals(mid.rescue, false);

  const atDeadline = shouldRescueAwaitingActivation({
    nowMs: deadline,
    ackStatus: "pending",
    ackDeadlineAt: new Date(deadline).toISOString(),
    graceSeconds: 10,
    hasOpenLiveOffer: false,
  });
  assertEquals(atDeadline.rescue, true);
  assertEquals(atDeadline.reason, "acknowledgement_timeout");
});

Deno.test("soft presence reasons do not hard-block departure ack arm", () => {
  for (const r of ["driver_offline", "stale_heartbeat", "online_intent_false"]) {
    assert(isSoftPresenceIneligibilityForDepartureAck(r));
  }
  assertEquals(isSoftPresenceIneligibilityForDepartureAck("wallet_ineligible"), false);
});

Deno.test("countdown constant and exclusive timeout reason", () => {
  assertEquals(PHASE5_DEPARTURE_ACK_COUNTDOWN_SECONDS, 45);
  assertEquals(PHASE5_ACK_BOUNDARY.countdownSeconds, 45);
  assertEquals(PHASE5_ACK_BOUNDARY.headingToPickupAction, "heading_to_pickup");
  assertEquals(
    SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.acknowledgementTimeout,
    "acknowledgement_timeout",
  );
  const now = Date.parse("2026-11-12T19:00:00.000Z");
  assertEquals(
    computeDepartureAckDeadlineMs({ nowMs: now, countdownSeconds: 45 }),
    now + 45_000,
  );
});

Deno.test("MK-261205-003: presentation-relative 30s/75s extension policy", () => {
  assertEquals(PHASE5_PRESENTATION_MIN_RESPONSE_MS, 30_000);
  assertEquals(PHASE5_PRESENTATION_HARD_CUSTOMER_BOUND_MS, 75_000);

  const armed = Date.parse("2026-12-05T19:39:01.000Z");
  const nowLate = Date.parse("2026-12-05T19:39:40.000Z"); // 39s after arm
  const expires = Date.parse("2026-12-05T19:39:46.000Z"); // 6s remaining

  const extend = computeExclusivePresentationWindowExtension({
    nowMs: nowLate,
    armedAtMs: armed,
    currentExpiresAtMs: expires,
    alreadyExtended: false,
    offerStatus: "pending",
    scheduledStatus: "awaiting_activation_accept",
    scheduledAckStatus: "pending",
    departureAcknowledgement: true,
  });
  assertEquals(extend.extend, true);
  assertEquals(extend.reason, "presentation_min_response");
  // now+30s = 19:40:10; arm+75s = 19:40:16 → min is now+30s
  assertEquals(extend.newExpiresAtMs, nowLate + 30_000);

  assertEquals(
    computeExclusivePresentationWindowExtension({
      nowMs: nowLate,
      armedAtMs: armed,
      currentExpiresAtMs: expires,
      alreadyExtended: true,
      offerStatus: "pending",
      scheduledStatus: "awaiting_activation_accept",
      scheduledAckStatus: "pending",
      departureAcknowledgement: true,
    }).reason,
    "already_extended",
  );

  // Sufficient remaining (≥30s) — keep normal 45s window.
  assertEquals(
    computeExclusivePresentationWindowExtension({
      nowMs: armed + 5_000,
      armedAtMs: armed,
      currentExpiresAtMs: armed + 45_000,
      alreadyExtended: false,
      offerStatus: "pending",
      scheduledStatus: "awaiting_activation_accept",
      scheduledAckStatus: "pending",
      departureAcknowledgement: true,
    }).reason,
    "sufficient_remaining",
  );

  // Never revive expired.
  assertEquals(
    computeExclusivePresentationWindowExtension({
      nowMs: expires + 1_000,
      armedAtMs: armed,
      currentExpiresAtMs: expires,
      alreadyExtended: false,
      offerStatus: "pending",
      scheduledStatus: "awaiting_activation_accept",
      scheduledAckStatus: "pending",
      departureAcknowledgement: true,
    }).reason,
    "already_expired",
  );

  // Instant / non-departure-ack never extends.
  assertEquals(
    computeExclusivePresentationWindowExtension({
      nowMs: nowLate,
      armedAtMs: armed,
      currentExpiresAtMs: expires,
      alreadyExtended: false,
      offerStatus: "pending",
      scheduledStatus: "searching",
      scheduledAckStatus: "pending",
      departureAcknowledgement: false,
    }).reason,
    "not_departure_ack",
  );

  // Cap at armed+75s when now+30 would exceed.
  const nearCapNow = armed + 50_000; // 25s left until hard cap
  const nearCapExpires = nearCapNow + 5_000;
  const capped = computeExclusivePresentationWindowExtension({
    nowMs: nearCapNow,
    armedAtMs: armed,
    currentExpiresAtMs: nearCapExpires,
    alreadyExtended: false,
    offerStatus: "pending",
    scheduledStatus: "awaiting_activation_accept",
    scheduledAckStatus: "pending",
    departureAcknowledgement: true,
  });
  assertEquals(capped.extend, true);
  assertEquals(capped.newExpiresAtMs, armed + 75_000);
});

Deno.test("MK-261205-003: presentation miss does not hard-exclude", () => {
  assertEquals(wasExclusiveActivationPresented(null), false);
  assertEquals(wasExclusiveActivationPresented({ ack_at: null }), false);
  assertEquals(
    wasExclusiveActivationPresented({ ack_at: "2026-12-05T19:39:10.000Z" }),
    true,
  );

  const miss = resolveExclusiveActivationTimeoutDisposition({
    offerPresented: false,
  });
  assertEquals(miss.reason, SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.activationPresentationMiss);
  assertEquals(miss.excludeDriver, false);
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({
      reason: miss.reason,
      offerPresented: false,
    }),
    false,
  );

  const genuine = resolveExclusiveActivationTimeoutDisposition({
    offerPresented: true,
  });
  assertEquals(genuine.reason, SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.acknowledgementTimeout);
  assertEquals(genuine.excludeDriver, true);
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({
      reason: genuine.reason,
      offerPresented: true,
    }),
    true,
  );

  // Technical arm failures never exclude.
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({
      reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.netUnavailableBypass,
      offerPresented: false,
    }),
    false,
  );
  assertEquals(
    shouldHardExcludeOnExclusiveRescue({
      reason: SCHEDULED_ACTIVATION_EXCLUSIVE_REASON.insertBlockedBypass,
      offerPresented: false,
    }),
    false,
  );
});

Deno.test("source lock: runner arms departure ack; never activate_now", async () => {
  const runner = await Deno.readTextFile(
    new URL("../../functions/scheduled-dispatch/lib/runConfirmedJitActivationPass.ts", import.meta.url),
  );
  assert(runner.includes("SCHEDULED_JIT_ARM_DEPARTURE_ACK"));
  assert(runner.includes("allowOfflineForDepartureAck"));
  assert(runner.includes("departureAcknowledgement"));
  assert(!runner.includes("buildConfirmedActivationPatch"));
  assert(runner.includes("Phase 5 fail-closed"));
  // Capability-aware: global flag alone is insufficient.
  assert(runner.includes("resolveDepartureAckExecutionModeForDriver"));
  assert(runner.includes("loadDriverClientCapabilitySnapshot"));

  const checkin = await Deno.readTextFile(
    new URL("../../functions/scheduled-checkin/index.ts", import.meta.url),
  );
  assert(checkin.includes("SCHEDULED_DEPARTURE_ACK_SUCCESS"));
  assert(checkin.includes("heading_to_pickup"));
  assert(checkin.includes("buildDepartureAckAcknowledgedFields"));
  assert(checkin.includes("scheduled_ack_deadline_at"));
  assert(checkin.includes("ACK_EXPIRED"));

  const bind = await Deno.readTextFile(
    new URL("../../functions/bind-driver-device-token/index.ts", import.meta.url),
  );
  assert(bind.includes("client_capabilities"));
  assert(bind.includes("client_capabilities_updated_at"));
});
