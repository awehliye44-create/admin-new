/**
 * Adaptive JIT bidirectional sticky postpone lock (MK-261213-002).
 * Run:
 *   deno test --no-check --allow-read \
 *     supabase/tests/_shared/scheduledJitAdaptivePostponeLock.test.ts
 */
import {
  assertEquals,
  assert,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildJitPostponeEvidenceKey,
  computeJitDepartureDeadlineMs,
  expectedPostponeConfirmSamplesForCas,
  reconcileStickyJitDeadline,
  resolveAdaptivePostponeFlagOffRollback,
  resolveScheduledJitActivationConfig,
  SCHEDULED_JIT_ACTIVATION_DEFAULTS,
  SCHEDULED_JIT_POSTPONE_CONFIRM_SAMPLES,
  SCHEDULED_JIT_POSTPONE_MIN_CONFIRM_GAP_MS,
  shouldArmAfterFreshDeadlineRead,
  shouldEmitAdaptiveDeadlineAudit,
} from "../../functions/_shared/scheduledJitActivationSSOT.ts";
import { fromFileUrl } from "https://deno.land/std@0.224.0/path/from_file_url.ts";
import { join } from "https://deno.land/std@0.224.0/path/join.ts";

const REPO = fromFileUrl(new URL("../../..", import.meta.url));

Deno.test("adaptive postpone flag defaults OFF (earlier-only)", () => {
  assertEquals(SCHEDULED_JIT_ACTIVATION_DEFAULTS.adaptivePostponeEnabled, false);
  const cfg = resolveScheduledJitActivationConfig({});
  assertEquals(cfg.adaptivePostponeEnabled, false);
  const explicitOff = resolveScheduledJitActivationConfig({
    jit_adaptive_postpone_enabled: false,
  });
  assertEquals(explicitOff.adaptivePostponeEnabled, false);
  const on = resolveScheduledJitActivationConfig({
    jit_adaptive_postpone_enabled: true,
  });
  assertEquals(on.adaptivePostponeEnabled, true);
});

Deno.test("flag-off rollback restores pre-postpone sticky", () => {
  const pre = Date.parse("2026-12-13T19:42:00.000Z");
  const postponed = Date.parse("2026-12-13T20:18:00.000Z");
  const rb = resolveAdaptivePostponeFlagOffRollback({
    adaptivePostponeEnabled: false,
    currentDeadlineMs: postponed,
    prePostponeDeadlineMs: pre,
    hadPendingPostpone: false,
  });
  assertEquals(rb.reason, "flag_off_rollback");
  assertEquals(rb.restoreDeadlineMs, pre);
  assert(rb.shouldRestore);

  const whileOn = resolveAdaptivePostponeFlagOffRollback({
    adaptivePostponeEnabled: true,
    currentDeadlineMs: postponed,
    prePostponeDeadlineMs: pre,
    hadPendingPostpone: true,
  });
  assertEquals(whileOn.reason, "flag_on");
  assertEquals(whileOn.shouldRestore, false);
});

Deno.test("CAS expected samples prevent overlapping double-count", () => {
  assertEquals(
    expectedPostponeConfirmSamplesForCas({
      reason: "postpone_pending",
      pendingBefore: null,
    }),
    0,
  );
  assertEquals(
    expectedPostponeConfirmSamplesForCas({
      reason: "postpone_pending",
      pendingBefore: {
        candidateDeadlineMs: 1,
        confirmSamples: 1,
        evidenceKey: "k",
        observedAtMs: 1,
      },
    }),
    1,
  );
  assertEquals(
    expectedPostponeConfirmSamplesForCas({
      reason: "postponed",
      pendingBefore: {
        candidateDeadlineMs: 1,
        confirmSamples: 1,
        evidenceKey: "k",
        observedAtMs: 1,
      },
    }),
    1,
  );
  assertEquals(
    shouldEmitAdaptiveDeadlineAudit("postpone_blocked_unreliable"),
    false,
  );
  assertEquals(shouldEmitAdaptiveDeadlineAudit("postponed"), true);
});

Deno.test("adaptive postpone: two-pass confirm + conservative candidate", () => {
  assertEquals(SCHEDULED_JIT_POSTPONE_CONFIRM_SAMPLES, 2);
  const pickup = Date.parse("2026-12-13T20:30:00.000Z");
  const sticky = Date.parse("2026-12-13T19:42:00.000Z");
  const c1 = computeJitDepartureDeadlineMs({
    scheduledAtMs: pickup,
    driverToPickupEtaMinutes: 4,
    config: SCHEDULED_JIT_ACTIVATION_DEFAULTS,
  }).deadlineMs;
  const c2 = computeJitDepartureDeadlineMs({
    scheduledAtMs: pickup,
    driverToPickupEtaMinutes: 6,
    config: SCHEDULED_JIT_ACTIVATION_DEFAULTS,
  }).deadlineMs;
  assert(c1 > sticky + 2 * 60_000);
  assert(c2 > sticky + 2 * 60_000);
  assert(c2 < c1); // ETA 6 → earlier deadline than ETA 4

  const key = buildJitPostponeEvidenceKey({
    tripId: "t1",
    confirmedDriverId: "d1",
    pickupLat: 52.0406,
    pickupLng: -0.7594,
    basisScheduledAtMs: pickup,
  });

  const p1 = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: c1,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: true,
    lifecycleAllowsPostpone: true,
    evidenceKey: key,
  });
  assertEquals(p1.reason, "postpone_pending");

  const p2 = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: c2,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: true,
    lifecycleAllowsPostpone: true,
    evidenceKey: key,
    pendingPostpone: p1.pendingPostpone,
    nowMs: (p1.pendingPostpone?.observedAtMs ?? 0) + SCHEDULED_JIT_POSTPONE_MIN_CONFIRM_GAP_MS,
  });
  assertEquals(p2.reason, "postponed");
  assertEquals(p2.deadlineMs, c2); // conservative = min(c1, c2)
});

Deno.test("adaptive postpone: haversine/unreliable never postpones", () => {
  const pickup = Date.parse("2026-12-13T20:30:00.000Z");
  const sticky = Date.parse("2026-12-13T19:42:00.000Z");
  const later = sticky + 30 * 60_000;
  const blocked = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: later,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: false,
    lifecycleAllowsPostpone: true,
    evidenceKey: "k",
  });
  assertEquals(blocked.reason, "postpone_blocked_unreliable");
  assertEquals(blocked.deadlineMs, sticky);
});

Deno.test("adaptive postpone: armed / due never postpone", () => {
  const pickup = Date.parse("2026-12-13T20:30:00.000Z");
  const sticky = Date.parse("2026-12-13T19:42:00.000Z");
  const later = sticky + 30 * 60_000;
  const armed = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: later,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: true,
    lifecycleAllowsPostpone: false,
    evidenceKey: "k",
  });
  assertEquals(armed.reason, "postpone_blocked_armed");

  const due = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: later,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: true,
    lifecycleAllowsPostpone: true,
    evidenceKey: "k",
    previousDeadlineAlreadyDue: true,
  });
  assertEquals(due.reason, "postpone_blocked_due");
  assertEquals(due.deadlineMs, sticky);
});

Deno.test("adaptive postpone: pull-earlier remains immediate", () => {
  const pickup = Date.parse("2026-12-13T20:30:00.000Z");
  const sticky = Date.parse("2026-12-13T20:00:00.000Z");
  const earlier = sticky - 10 * 60_000;
  const pulled = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: earlier,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: true,
    lifecycleAllowsPostpone: true,
    evidenceKey: "k",
    pendingPostpone: {
      candidateDeadlineMs: sticky + 20 * 60_000,
      confirmSamples: 1,
      evidenceKey: "k",
      observedAtMs: Date.parse("2026-12-13T18:00:00.000Z"),
    },
  });
  assertEquals(pulled.reason, "pulled_earlier");
  assertEquals(pulled.deadlineMs, earlier);
  assertEquals(pulled.pendingPostpone, null);
});

Deno.test("adaptive postpone: formula still 5 early + local/long buffers", () => {
  const pickup = Date.parse("2026-12-13T20:30:00.000Z");
  const local = computeJitDepartureDeadlineMs({
    scheduledAtMs: pickup,
    driverToPickupEtaMinutes: 4,
    config: SCHEDULED_JIT_ACTIVATION_DEFAULTS,
  });
  assertEquals(local.earlyArrivalMinutes, 5);
  assertEquals(local.safetyBufferMinutes, 3);
  assertEquals(local.kind, "local");
  // 20:30 - 5 - 4 - 3 = 20:18
  assertEquals(new Date(local.deadlineMs).toISOString(), "2026-12-13T20:18:00.000Z");

  const long = computeJitDepartureDeadlineMs({
    scheduledAtMs: pickup,
    driverToPickupEtaMinutes: 40,
    config: SCHEDULED_JIT_ACTIVATION_DEFAULTS,
  });
  assertEquals(long.earlyArrivalMinutes, 5);
  assertEquals(long.safetyBufferMinutes, 5);
  assertEquals(long.kind, "long");
});


Deno.test("overlapping cron cannot double-count within min confirm gap", () => {
  const pickup = Date.parse("2026-12-13T20:30:00.000Z");
  const sticky = Date.parse("2026-12-13T19:42:00.000Z");
  const later = sticky + 30 * 60_000;
  const t0 = Date.parse("2026-12-13T18:00:00.000Z");
  const key = "k";
  const pass1 = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: later,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: true,
    lifecycleAllowsPostpone: true,
    evidenceKey: key,
    nowMs: t0,
  });
  assertEquals(pass1.reason, "postpone_pending");
  assertEquals(pass1.pendingPostpone?.confirmSamples, 1);

  // Worker B reads after A wrote samples=1, same second — must NOT postpone.
  const overlap = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: later + 60_000,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: true,
    lifecycleAllowsPostpone: true,
    evidenceKey: key,
    pendingPostpone: pass1.pendingPostpone,
    nowMs: t0 + 5_000,
  });
  assertEquals(overlap.reason, "postpone_pending");
  assertEquals(overlap.deadlineMs, sticky);
  assertEquals(overlap.pendingPostpone?.confirmSamples, 1);

  const pass2 = reconcileStickyJitDeadline({
    previousDeadlineMs: sticky,
    candidateDeadlineMs: later,
    oscillationToleranceMinutes: 2,
    currentScheduledAtMs: pickup,
    allowPostpone: true,
    postponeEvidenceReliable: true,
    lifecycleAllowsPostpone: true,
    evidenceKey: key,
    pendingPostpone: pass1.pendingPostpone,
    nowMs: t0 + SCHEDULED_JIT_POSTPONE_MIN_CONFIRM_GAP_MS,
  });
  assertEquals(pass2.reason, "postponed");
  assertEquals(pass2.deadlineMs, later);
});

Deno.test("stale arm blocked after deadline postponed", () => {
  const postponed = Date.parse("2026-12-13T20:18:00.000Z");
  const now = Date.parse("2026-12-13T19:43:00.000Z");
  const blocked = shouldArmAfterFreshDeadlineRead({
    nowMs: now,
    freshActivateAtMs: postponed,
  });
  assertEquals(blocked.allowArm, false);
  assertEquals(blocked.reason, "deadline_postponed_not_due");

  const due = shouldArmAfterFreshDeadlineRead({
    nowMs: postponed + 1_000,
    freshActivateAtMs: postponed,
  });
  assertEquals(due.allowArm, true);
});

Deno.test("flag-off rollback preserves newer earlier sticky", () => {
  const pre = Date.parse("2026-12-13T19:42:00.000Z");
  const pulledEarlier = Date.parse("2026-12-13T19:30:00.000Z");
  const keep = resolveAdaptivePostponeFlagOffRollback({
    adaptivePostponeEnabled: false,
    currentDeadlineMs: pulledEarlier,
    prePostponeDeadlineMs: pre,
    hadPendingPostpone: false,
  });
  assertEquals(keep.shouldRestore, false);
  assertEquals(keep.reason, "flag_off_noop");
});

Deno.test("flag-off restore that is already due remains armable", () => {
  const pre = Date.parse("2026-12-13T19:42:00.000Z");
  const postponed = Date.parse("2026-12-13T20:18:00.000Z");
  const now = Date.parse("2026-12-13T19:45:00.000Z");
  const rb = resolveAdaptivePostponeFlagOffRollback({
    adaptivePostponeEnabled: false,
    currentDeadlineMs: postponed,
    prePostponeDeadlineMs: pre,
    hadPendingPostpone: false,
  });
  assertEquals(rb.restoreDeadlineMs, pre);
  const arm = shouldArmAfterFreshDeadlineRead({
    nowMs: now,
    freshActivateAtMs: rb.restoreDeadlineMs,
  });
  assertEquals(arm.allowArm, true);
  assertEquals(arm.reason, "deadline_still_due");
});

Deno.test("adaptive postpone: pass + migration + SSOT wiring locked", async () => {
  const ssot = await Deno.readTextFile(
    join(REPO, "supabase/functions/_shared/scheduledJitActivationSSOT.ts"),
  );
  assert(ssot.includes("postpone_pending"));
  assert(ssot.includes("previousDeadlineAlreadyDue"));
  assert(ssot.includes("adaptivePostponeEnabled"));
  assert(!ssot.includes("Sticky deadline: never postpone"));

  const pass = await Deno.readTextFile(
    join(
      REPO,
      "supabase/functions/scheduled-dispatch/lib/runConfirmedJitActivationPass.ts",
    ),
  );
  assert(pass.includes("SCHEDULED_JIT_ADAPTIVE_DEADLINE"));
  assert(pass.includes("buildJitPostponeEvidenceKey"));
  assert(pass.includes("allowPostpone: adaptiveFlagOn && postponeEvidenceReliable"));
  assert(pass.includes("expectedPostponeConfirmSamplesForCas"));
  assert(pass.includes("shouldArmAfterFreshDeadlineRead"));
  assert(pass.includes("SCHEDULED_JIT_ARM_SKIPPED_STALE_DEADLINE"));
  assert(pass.includes("resolveAdaptivePostponeFlagOffRollback"));
  assert(pass.includes('is("scheduled_jit_activated_at", null)'));
  assert(pass.includes("scheduled_jit_postpone_confirm_samples"));

  const routeCache = await Deno.readTextFile(
    join(REPO, "supabase/functions/_shared/routeCache.ts"),
  );
  assert(routeCache.includes("HIT"));
  assert(routeCache.includes("MISS"));
  assert(routeCache.includes("calling Google"));

  const migration = await Deno.readTextFile(
    join(
      REPO,
      "supabase/migrations/20270314120000_adaptive_jit_postpone_confirmation.sql",
    ),
  );
  assert(migration.includes("jit_adaptive_postpone_enabled"));
  assert(migration.includes("DEFAULT false"));
  assert(migration.includes("scheduled_jit_postpone_candidate_at"));
  assert(migration.includes("scheduled_jit_postpone_confirm_samples"));
  assert(migration.includes("scheduled_jit_postpone_evidence_key"));
  assert(migration.includes("scheduled_jit_pre_postpone_activate_at"));
  assert(migration.includes("scheduled_jit_postpone_observed_at"));
  assert(migration.includes("canonical ordering"));

  const index = await Deno.readTextFile(
    join(REPO, "supabase/functions/scheduled-dispatch/index.ts"),
  );
  assert(index.includes("jit_adaptive_postpone_enabled"));
});
