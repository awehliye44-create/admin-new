/**
 * CN1/CN2/CN3 — Durable Customer lifecycle notify locks.
 *
 * Run: deno test --allow-read supabase/tests/_shared/customerLifecycleNotifyDurableCNLock.test.ts
 */
import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  buildSn1NotificationId,
  decideLifecycleIntentPersist,
  decideLifecycleSendLease,
  isSn1LifecycleNotificationId,
  isSn1LifecycleNotifyObsolete,
  resolveLifecycleDeliveryOutcome,
  sn1KindFromNotificationId,
  CN2_APPROACHING_MAX_DISTANCE_METERS,
  driverApproachingCopy,
  scheduledReminder15mCopy,
} from "../../functions/_shared/customerLifecycleNotifyDurableSSOT.ts";
import {
  approachingEventAlreadyClaimed,
  decideDriverApproachingEligibility,
  haversineMeters,
} from "../../functions/scheduled-dispatch/lib/customerApproachingNotifySSOT.ts";
import {
  decideScheduledReminder15mEligibility,
} from "../../functions/scheduled-dispatch/lib/customerScheduledReminderSSOT.ts";

const TRIP = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const DRIVER = "driver-1111-2222-3333-444444444444";
const PASSENGER = "pass-1111-2222-3333-444444444444";

Deno.test("CN1 notification ids are stable per event / assignment / stop", () => {
  assertEquals(
    buildSn1NotificationId("driver_arrived", TRIP, { assignmentKey: DRIVER }),
    `cn1:driver_arrived:${TRIP}:${DRIVER}`,
  );
  assertEquals(
    buildSn1NotificationId("trip_started", TRIP),
    `cn1:trip_started:${TRIP}`,
  );
  assertEquals(
    buildSn1NotificationId("intermediate_stop_arrived", TRIP, { stopId: "2" }),
    `cn1:intermediate_stop_arrived:${TRIP}:2`,
  );
  assertEquals(
    buildSn1NotificationId("driver_approaching", TRIP, { assignmentKey: DRIVER }),
    `cn1:driver_approaching:${TRIP}:${DRIVER}`,
  );
  assertEquals(
    buildSn1NotificationId("scheduled_reminder_15m", TRIP),
    `cn1:scheduled_reminder_15m:${TRIP}`,
  );
  assertEquals(
    sn1KindFromNotificationId(`cn1:driver_arrived:${TRIP}:${DRIVER}`),
    "driver_arrived",
  );
  assertEquals(
    isSn1LifecycleNotificationId(`cn1:trip_completed:${TRIP}`),
    true,
  );
});

Deno.test("CN1 duplicate arrive (manual+auto) shares one durable identity", () => {
  const id = buildSn1NotificationId("driver_arrived", TRIP, {
    assignmentKey: DRIVER,
  });
  const first = decideLifecycleIntentPersist({ existing: null });
  assertEquals(first.action, "insert_pending");
  const second = decideLifecycleIntentPersist({
    existing: { status: "pending" },
  });
  assertEquals(second.action, "already_durable");
  const afterSent = decideLifecycleIntentPersist({
    existing: { status: "sent" },
  });
  assertEquals(afterSent.action, "already_durable");
  assertEquals(id.includes(DRIVER), true);
});

Deno.test("CN1 anti-stale: approaching obsolete after arrive; completed relevant when completed", () => {
  const approaching = isSn1LifecycleNotifyObsolete({
    kind: "driver_approaching",
    trip: {
      status: "arrived_at_pickup",
      passengerId: PASSENGER,
      driverId: DRIVER,
      arrivedAt: "2026-11-28T20:00:00Z",
    },
    claimedPassengerId: PASSENGER,
    claimedConfirmedDriverId: DRIVER,
  });
  assertEquals(approaching.obsolete, true);

  const completed = isSn1LifecycleNotifyObsolete({
    kind: "trip_completed",
    trip: {
      status: "completed",
      passengerId: PASSENGER,
      completedAt: "2026-11-28T21:00:00Z",
    },
    claimedPassengerId: PASSENGER,
  });
  assertEquals(completed.obsolete, false);
});

Deno.test("CN1 no_tokens is reclaimable; ambiguous stays terminal", () => {
  assertEquals(
    resolveLifecycleDeliveryOutcome({ httpOk: true, sent: 0, reason: "no_tokens" })
      .status,
    "failed",
  );
  const lease = decideLifecycleSendLease({
    existing: {
      status: "failed",
      updatedAtIso: new Date().toISOString(),
      attempts: 1,
    },
    nowMs: Date.now(),
  });
  assertEquals(lease.action, "lease_sending");
  assertEquals(
    resolveLifecycleDeliveryOutcome({
      httpOk: true,
      sent: null,
      reason: null,
    }).status,
    "ambiguous",
  );
  assertEquals(
    decideLifecycleSendLease({
      existing: {
        status: "ambiguous",
        updatedAtIso: new Date().toISOString(),
        attempts: 1,
      },
      nowMs: Date.now(),
    }).action,
    "skip",
  );
});

Deno.test("CN2 approaching gate: distance + ETA + oscillation one-shot", () => {
  // ~0.3 miles
  const near = haversineMeters(51.5, -0.12, 51.502, -0.12);
  assertEquals(near < CN2_APPROACHING_MAX_DISTANCE_METERS, true);

  const ok = decideDriverApproachingEligibility({
    tripStatus: "en_route_to_pickup",
    driverLat: 51.5,
    driverLng: -0.12,
    pickupLat: 51.502,
    pickupLng: -0.12,
    gpsAgeMs: 5_000,
    etaMinutes: 1.5,
    etaFresh: true,
  });
  assertEquals(ok.eligible, true);

  const far = decideDriverApproachingEligibility({
    tripStatus: "en_route_to_pickup",
    driverLat: 51.5,
    driverLng: -0.12,
    pickupLat: 51.6,
    pickupLng: -0.12,
    gpsAgeMs: 5_000,
    etaMinutes: 1,
    etaFresh: true,
  });
  assertEquals(far.eligible, false);

  const etaHigh = decideDriverApproachingEligibility({
    tripStatus: "en_route_to_pickup",
    driverLat: 51.5,
    driverLng: -0.12,
    pickupLat: 51.502,
    pickupLng: -0.12,
    gpsAgeMs: 5_000,
    etaMinutes: 5,
    etaFresh: true,
  });
  assertEquals(etaHigh.eligible, false);

  const staleEta = decideDriverApproachingEligibility({
    tripStatus: "en_route_to_pickup",
    driverLat: 51.5,
    driverLng: -0.12,
    pickupLat: 51.502,
    pickupLng: -0.12,
    gpsAgeMs: 5_000,
    etaMinutes: 1,
    etaFresh: false,
  });
  assertEquals(staleEta.eligible, false);

  // Oscillation: second crossing does not create a new logical event once claimed.
  assertEquals(approachingEventAlreadyClaimed(true), true);
  assertEquals(approachingEventAlreadyClaimed(false), false);
  assertEquals(
    decideLifecycleIntentPersist({ existing: { status: "sent" } }).action,
    "already_durable",
  );

  const copy = driverApproachingCopy();
  assertEquals(copy.title.includes("almost here"), true);
});

Deno.test("CN3 reminder window + obsolete after activation", () => {
  const now = Date.parse("2026-11-28T20:00:00Z");
  const ok = decideScheduledReminder15mEligibility({
    status: "scheduled",
    scheduledStatus: "driver_assigned",
    scheduledAt: new Date(now + 15 * 60_000).toISOString(),
    isScheduled: true,
    nowMs: now,
  });
  assertEquals(ok.eligible, true);

  const outside = decideScheduledReminder15mEligibility({
    status: "scheduled",
    scheduledAt: new Date(now + 30 * 60_000).toISOString(),
    nowMs: now,
  });
  assertEquals(outside.eligible, false);

  const activated = decideScheduledReminder15mEligibility({
    status: "en_route_to_pickup",
    scheduledAt: new Date(now + 15 * 60_000).toISOString(),
    nowMs: now,
  });
  assertEquals(activated.eligible, false);

  const copy = scheduledReminder15mCopy();
  assertEquals(copy.title.includes("scheduled ride"), true);
});

Deno.test("CN1/CN2/CN3 wiring locks", async () => {
  const stop = await Deno.readTextFile(
    new URL("../../functions/stop-workflow/index.ts", import.meta.url),
  );
  assertStringIncludes(stop, 'kind: "driver_arrived"');
  assertStringIncludes(stop, 'kind: "trip_started"');
  assertStringIncludes(stop, 'kind: "trip_completed"');
  assertStringIncludes(stop, "persistCustomerLifecycleNotifyIntent");
  assertStringIncludes(stop, "deliverCustomerLifecycleNotify");
  // No raw notify for primary lifecycle events on stop-workflow.
  assertEquals(stop.includes("notifyCustomerTripLifecycle"), false);
  // Driver CTA path: persist must not block respondOk (P2 + reconcile).
  const completeIdx = stop.lastIndexOf("case 'complete_trip'");
  const completeBlock = stop.slice(completeIdx);
  const successAt = completeBlock.indexOf('[stop-workflow] COMPLETE_TRIP success');
  const p2At = completeBlock.lastIndexOf(', "complete_trip_p2"');
  const scheduleAt = completeBlock.lastIndexOf("scheduleEdgeBackground", p2At);
  assertEquals(successAt > 0 && scheduleAt > successAt && p2At > scheduleAt, true);
  const betweenSuccessAndSchedule = completeBlock.slice(successAt, scheduleAt);
  assertEquals(
    betweenSuccessAndSchedule.includes("await persistCustomerLifecycleNotifyIntent"),
    false,
  );

  const checkin = await Deno.readTextFile(
    new URL("../../functions/scheduled-checkin/index.ts", import.meta.url),
  );
  assertStringIncludes(checkin, 'kind: "driver_en_route"');

  const accept = await Deno.readTextFile(
    new URL("../../functions/accept-offer/index.ts", import.meta.url),
  );
  assertStringIncludes(accept, "persistCustomerLifecycleNotifyIntent");
  assertStringIncludes(accept, "deliverCustomerLifecycleNotify");
  // Instant Accept: no on-path await persist between seed and P2 schedule.
  const seedAt = accept.indexOf("Minimal authoritative seed from RPC");
  const scheduleAfterSeed = accept.indexOf(
    "scheduleAcceptOfferBackground",
    seedAt,
  );
  assertEquals(seedAt > 0 && scheduleAfterSeed > seedAt, true);
  const betweenSeedAndP2 = accept.slice(seedAt, scheduleAfterSeed);
  assertEquals(
    betweenSeedAndP2.includes("await persistCustomerLifecycleNotifyIntent"),
    false,
  );

  const dispatch = await Deno.readTextFile(
    new URL("../../functions/scheduled-dispatch/index.ts", import.meta.url),
  );
  assertStringIncludes(dispatch, "runCustomerApproachingNotifyPass");
  assertStringIncludes(dispatch, "runCustomerScheduledReminder15mPass");
  // Always log scanned/claimed/delivered — zero claimed is evidence, not silence.
  assertStringIncludes(dispatch, "[scheduled-dispatch] CN2/CN3 notify");

  const pass = await Deno.readTextFile(
    new URL(
      "../../functions/scheduled-dispatch/lib/customerApproachingAndReminderPass.ts",
      import.meta.url,
    ),
  );
  assertStringIncludes(pass, "skipReasons");
  assertStringIncludes(pass, 'kind: "driver_approaching"');
  assertStringIncludes(pass, 'kind: "scheduled_reminder_15m"');
  assertStringIncludes(pass, "persistCustomerLifecycleNotifyIntent");
  assertStringIncludes(pass, "deliverCustomerLifecycleNotify");

  const durable = await Deno.readTextFile(
    new URL(
      "../../functions/_shared/customerLifecycleNotifyDurable.ts",
      import.meta.url,
    ),
  );
  assertStringIncludes(durable, "cn1_reconcile_missing_live_lifecycle_intents");
});

Deno.test("CN3 fixture: qualifying booking yields durable reminder id", () => {
  const now = Date.parse("2026-11-30T18:00:00Z");
  const scheduledAt = new Date(now + 15 * 60_000).toISOString();
  const gate = decideScheduledReminder15mEligibility({
    status: "scheduled",
    scheduledStatus: "confirmed",
    scheduledAt,
    isScheduled: true,
    nowMs: now,
  });
  assertEquals(gate.eligible, true);
  const notificationId = buildSn1NotificationId(
    "scheduled_reminder_15m",
    TRIP,
  );
  assertEquals(notificationId, `cn1:scheduled_reminder_15m:${TRIP}`);
  assertEquals(
    decideLifecycleIntentPersist({ existing: null }).action,
    "insert_pending",
  );
});

Deno.test("CN2 fixture: qualifying en_route yields approaching id once", () => {
  const gate = decideDriverApproachingEligibility({
    tripStatus: "en_route_to_pickup",
    driverLat: 51.5,
    driverLng: -0.12,
    pickupLat: 51.502,
    pickupLng: -0.12,
    gpsAgeMs: 5_000,
    etaMinutes: 1,
    etaFresh: true,
  });
  assertEquals(gate.eligible, true);
  const notificationId = buildSn1NotificationId("driver_approaching", TRIP, {
    assignmentKey: DRIVER,
  });
  assertEquals(
    notificationId,
    `cn1:driver_approaching:${TRIP}:${DRIVER}`,
  );
  assertEquals(approachingEventAlreadyClaimed(true), true);
  assertEquals(
    decideLifecycleIntentPersist({ existing: { status: "sent" } }).action,
    "already_durable",
  );
});

Deno.test("CN1 complete tip-window PENDING runs in parallel with settlement stamp", async () => {
  const stop = await Deno.readTextFile(
    new URL("../../functions/stop-workflow/index.ts", import.meta.url),
  );
  const completeIdx = stop.lastIndexOf("case 'complete_trip'");
  const block = stop.slice(completeIdx);
  assertStringIncludes(block, "Promise.all([");
  assertStringIncludes(block, "postPendingEntitlement(pendingSourceForParallel)");
  assertStringIncludes(block, "tipSettlementPatch");
});
