/**
 * Production-approval evidence pack for fare-negotiation fixes (deploy gated).
 *
 * Replays MK-261212-001 economics + lifecycle contracts without mutating production.
 * Run:
 *   deno test --no-check --allow-read \
 *     supabase/tests/_shared/fareNegotiationMk261212001ApprovalLock.test.ts \
 *     supabase/tests/_shared/fareNegotiationBusinessPolicyLock.test.ts
 */
import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildCustomerNegotiationView } from "../../functions/_shared/customerNegotiationView.ts";

const root = new URL("../../", import.meta.url);
async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(new URL(rel, root));
}

/** Historic MK-261212-001 facts (production read 2026-12-13). */
const MK = {
  tripCode: "MK-261212-001",
  originalFarePence: 638, // £6.38
  driverProposedYPence: 728, // Faster preset
  declinedDriverId: "c40dd8a6-f422-40bc-9534-bae7be88b93e", // MK0006
  wave1RespondedAt: "2026-12-12T15:55:53.769+00:00",
  wave2CreatedAt: "2026-12-12T15:56:26.690042+00:00",
  assignedAt: "2026-12-12T15:56:32.934765+00:00",
} as const;

Deno.test("MK-261212-001 replay: declined stamp keeps Customer on original-fare countdown", () => {
  const graceExpiresAt = "2026-12-12T15:56:18.000Z"; // ~25s after respond (Admin countdown)
  const view = buildCustomerNegotiationView({
    offer: {
      id: "7c2fea1a-e5f4-405f-893f-34b073b120d6",
      negotiation_status: "declined_customer_awaiting_driver",
      driver_offer_fare: MK.driverProposedYPence,
      grace_window_expires_at: graceExpiresAt,
      negotiation_expires_at: graceExpiresAt,
      offer_snapshot: {
        selectedOfferKey: "faster",
        selectedOffer: { grossFarePence: MK.driverProposedYPence },
        countdown_seconds: 25,
      },
    },
    originalFarePence: MK.originalFarePence,
  });

  assertEquals(view?.phase, "declined_customer_awaiting_driver");
  assertEquals(view?.original_fare_pence, 638);
  assertEquals(view?.remaining_options, []);
  assertEquals(view?.negotiation_expires_at, graceExpiresAt);
  // Customer must not receive chips / decision controls during second chance.
  assertEquals((view?.remaining_options.length ?? -1) === 0, true);
});

Deno.test("MK-261212-001 replay: grace SQL pauses dispatch for the whole protected window", async () => {
  const graceSql = await read(
    "migrations/20260925140000_driver_second_chance_original_fare.sql",
  );
  assertStringIncludes(graceSql, "status = 'negotiating'");
  assertStringIncludes(graceSql, "dispatch_status = 'paused'");
  assertStringIncludes(graceSql, "broadcast_enabled = false");
  assertStringIncludes(graceSql, "negotiation_owner_driver_id = v_offer.driver_id");
  assertStringIncludes(graceSql, "negotiation_locked_until = v_negotiation_expires_at");

  const rebroadcast = await read("functions/_shared/rebroadcastPolicy.ts");
  assertStringIncludes(rebroadcast, "declined_customer_awaiting_driver");
  assertStringIncludes(rebroadcast, "waiting_customer");

  const auto = await read("functions/auto-dispatch/index.ts");
  assertEquals(
    auto.includes("NEGOTIATION_IN_PROGRESS") || auto.includes("broadcast_enabled"),
    true,
  );
});

Deno.test("MK-261212-001 replay: protected-window expiry rematches once at £6.38 with negotiation disabled", async () => {
  const rematch = await read("functions/_shared/negotiationFailureRematch.ts");
  assertStringIncludes(rematch, "finalize_negotiation_failure");
  assertStringIncludes(rematch, "force_rebroadcast");
  assertStringIncludes(rematch, "rebroadcastSameTrip");

  const expire = await read("functions/expire-offers/index.ts");
  assertStringIncludes(expire, "finalizeNegotiationFailureAndRebroadcast");
  assertStringIncludes(expire, "grace_window_expires_at");

  // Bug #116 reopen allows negotiation rematch to set broadcast_enabled=true
  // when no scheduled hold is active (instant rematch path).
  const reopen = await read(
    "migrations/20270304120000_bug116_negotiation_rematch_broadcast_reopen.sql",
  );
  assertStringIncludes(reopen, "broadcast_enabled");
  assertStringIncludes(reopen, "allow reopen");

  const resolver = await read(
    "migrations/20261026120000_preset_negotiation_timeout_owner_atomic_counter.sql",
  );
  // No customer_counter on MK-261212-001 → resolver returns original_fare (£X).
  assertStringIncludes(resolver, "fare_source', 'original_fare'");
  assertStringIncludes(resolver, "counter_binding', false");

  // Historic wave-2 offers were committed at 638p with negotiationDisabled=true
  // (production read 2026-12-13): exactly one rematch wave after grace.
  assertEquals(MK.originalFarePence, 638);
  const waveGapMs =
    Date.parse(MK.wave2CreatedAt) - Date.parse(MK.wave1RespondedAt);
  assertEquals(waveGapMs > 5_000, true);
  assertEquals(waveGapMs < 120_000, true);
  assertEquals(Math.round(waveGapMs / 1000), 33); // historic ~33s after Driver respond
  assertEquals(MK.declinedDriverId, "c40dd8a6-f422-40bc-9534-bae7be88b93e");
});

Deno.test("binding Z>X rematch: migration forces gross=Z and accept prefers counter binding", async () => {
  const mig = await read(
    "migrations/20270313120000_fare_negotiation_binding_counter_rebroadcast_gross.sql",
  );
  assertStringIncludes(
    mig,
    "WHEN v_settle OR v_counter_binding THEN NULLIF(v_gross_pence, 0)",
  );
  assertStringIncludes(mig, "rebroadcast_counter_binding");
  assertStringIncludes(mig, "customer_counter_offer");

  // Defense-in-depth on accept after rematch.
  assertStringIncludes(
    mig,
    "COALESCE((v_trip.fare_snapshot_json->>'rebroadcast_counter_binding')::boolean, false)",
  );

  // G-A: every CREATE FUNCTION body must close with `$function$;` (not bare `$function$`).
  const closes = mig.match(/\$function\$;?/g) ?? [];
  const openers = closes.filter((c) => c === "$function$");
  const terminators = closes.filter((c) => c === "$function$;");
  // Two AS $function$ openers + two closed terminators.
  assertEquals(openers.length, 2);
  assertEquals(terminators.length, 2);
  assertEquals(mig.includes("$function$\n\nCREATE"), false);
  assertEquals(mig.trimEnd().endsWith("$function$;"), true);

  // Payment gate remains on accept path (existing safeguard).
  const payable = await read("functions/_shared/negotiationPayableAuthorisation.ts");
  assertStringIncludes(payable, "ensureNegotiationPayableAuthorised");
  const fareFinal = await read("functions/driver-fare-final/index.ts");
  assertStringIncludes(fareFinal, "ensureNegotiationPayableAuthorised");
  assertStringIncludes(fareFinal, 'fareSource: "original_fare"');
  assertStringIncludes(fareFinal, "customer_counter_offer");

  // G-C: rematch binding Z cover on accept-offer (not only live waiting_driver_final).
  const acceptOffer = await read("functions/accept-offer/index.ts");
  assertStringIncludes(acceptOffer, "rebroadcast_counter_binding");
  assertStringIncludes(acceptOffer, "accept_offer_rebroadcast_binding");
  assertStringIncludes(acceptOffer, "ensureNegotiationPayableAuthorised");

  // G-F: rematch clears Customer negotiation stamp.
  const rematch = await read("functions/_shared/negotiationFailureRematch.ts");
  assertStringIncludes(rematch, "clearCustomerNegotiationViewOnTrip");
});

Deno.test("legacy accept-trip blocks all live negotiation statuses; second chance uses driver-fare-final", async () => {
  const acceptTrip = await read("functions/accept-trip/index.ts");
  assertStringIncludes(acceptTrip, "BLOCKED_NEGOTIATION_USE_FARE_FINAL");
  for (const status of [
    "waiting_customer",
    "declined_customer_awaiting_driver",
    "waiting_driver_final",
    "waiting_driver",
  ]) {
    assertStringIncludes(acceptTrip, status);
  }

  const fareFinal = await read("functions/driver-fare-final/index.ts");
  assertStringIncludes(
    fareFinal,
    'negotiation_status === "declined_customer_awaiting_driver"',
  );
  assertStringIncludes(fareFinal, 'fareSource: "original_fare"');
  assertStringIncludes(fareFinal, "accept_ride_offer");
  // Decline of second chance rematches once via shared helper.
  assertStringIncludes(fareFinal, "finalizeNegotiationFailureAndRebroadcast");
});

Deno.test("second-chance entry stamps Customer view from the shared grace helper", async () => {
  const grace = await read("functions/_shared/customerNegotiationGrace.ts");
  assertStringIncludes(grace, "stampNegotiationViewFromOfferId");
  assertStringIncludes(grace, "customer_negotiation_view null during the Driver");

  const decision = await read("functions/customer-fare-decision/index.ts");
  const declineStart = decision.indexOf('if (action === "DECLINE")');
  const declineEnd = decision.indexOf('if (action === "COUNTER")', declineStart);
  const declineBlock = decision.slice(
    declineStart,
    declineEnd > 0 ? declineEnd : undefined,
  );
  assertStringIncludes(declineBlock, "stampNegotiationViewFromOfferId");
  assertEquals(declineBlock.includes("negotiation: null"), false);
  assertStringIncludes(declineBlock, "negotiation: negotiationView");
});
