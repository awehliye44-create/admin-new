/**
 * Permanent ONECAB fare-negotiation business-policy SSOT lock.
 *
 * X = original fare, Y = Driver proposed, Z = Customer counteroffer.
 * Run: deno test --no-check --allow-read supabase/tests/_shared/fareNegotiationBusinessPolicyLock.test.ts
 */
import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { buildCustomerNegotiationView } from "../../functions/_shared/customerNegotiationView.ts";
import { DRIVER_SECOND_CHANCE_PHASE } from "../../functions/_shared/customerNegotiationGrace.ts";

const root = new URL("../../", import.meta.url);

async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(new URL(rel, root));
}

Deno.test("policy: Driver £Y is not stamped as trip fare until Customer accepts", async () => {
  const send = await read("migrations/20260922130000_preset_negotiation_in_card_ssot.sql");
  // driver_send_preset_offer must not call commit_negotiation_fare for Y.
  assertEquals(send.includes("driver_send_preset_offer"), true);
  assertEquals(
    /CREATE OR REPLACE FUNCTION public\.driver_send_preset_offer[\s\S]*?commit_negotiation_fare/
      .test(send),
    false,
  );
});

Deno.test("policy: Customer decline of £Y enters second chance at £X without rematch", async () => {
  const decision = await read("functions/customer-fare-decision/index.ts");
  const graceSql = await read(
    "migrations/20260925140000_driver_second_chance_original_fare.sql",
  );
  const rebroadcast = await read("functions/_shared/rebroadcastPolicy.ts");
  assertEquals(decision.includes("enterDriverSecondChanceAtOriginalFare"), true);
  assertEquals(decision.includes('action === "DECLINE"'), true);
  assertEquals(decision.includes("finalizeNegotiationFailureAndRebroadcast"), false);
  assertEquals(graceSql.includes("broadcast_enabled = false"), true);
  assertEquals(graceSql.includes("dispatch_status = 'paused'"), true);
  assertEquals(rebroadcast.includes(DRIVER_SECOND_CHANCE_PHASE), true);
});

Deno.test("policy: Customer declined phase is projected (not null) so UI stays on countdown", async () => {
  const decision = await read("functions/customer-fare-decision/index.ts");
  const view = buildCustomerNegotiationView({
    offer: {
      id: "o1",
      negotiation_status: "declined_customer_awaiting_driver",
      driver_offer_fare: 728,
      grace_window_expires_at: "2026-12-13T12:00:25.000Z",
    },
    originalFarePence: 638,
  });
  assertEquals(view?.phase, "declined_customer_awaiting_driver");
  assertEquals(view?.original_fare_pence, 638);
  assertEquals(view?.remaining_options.length, 0);
  // DECLINE must stamp + return negotiation view (never hardcode negotiation: null).
  const declineStart = decision.indexOf('if (action === "DECLINE")');
  const declineEnd = decision.indexOf('if (action === "COUNTER")', declineStart);
  const declineBlock = decision.slice(declineStart, declineEnd > 0 ? declineEnd : undefined);
  assertEquals(declineBlock.includes("stampNegotiationViewFromOfferId"), true);
  assertEquals(declineBlock.includes("negotiation: negotiationView"), true);
  assertEquals(declineBlock.includes("negotiation: null"), false);
});

Deno.test("policy: Customer £Z is binding; rematch uses resolve_negotiation_rebroadcast_fare", async () => {
  const counterSql = await read(
    "migrations/20261026120000_preset_negotiation_timeout_owner_atomic_counter.sql",
  );
  const failureRematch = await read("functions/_shared/negotiationFailureRematch.ts");
  assertEquals(counterSql.includes("resolve_negotiation_rebroadcast_fare"), true);
  assertEquals(counterSql.includes("customer_counter_offer"), true);
  assertEquals(counterSql.includes("commit_negotiation_fare"), true);
  assertEquals(failureRematch.includes("finalize_negotiation_failure"), true);
});

Deno.test("policy: binding Z rematch updates gross (Z>X safe) — migration present", async () => {
  const mig = await read(
    "migrations/20270313120000_fare_negotiation_binding_counter_rebroadcast_gross.sql",
  );
  assertStringIncludes(mig, "WHEN v_settle OR v_counter_binding THEN NULLIF(v_gross_pence, 0)");
  assertStringIncludes(mig, "rebroadcast_counter_binding");
  assertStringIncludes(mig, "customer_counter_offer");
});

Deno.test("policy: no rebroadcast while protected negotiation response pending", async () => {
  const auto = await read("functions/auto-dispatch/index.ts");
  const rebroadcast = await read("functions/_shared/rebroadcastPolicy.ts");
  assertEquals(auto.includes("NEGOTIATION_IN_PROGRESS") || auto.includes("broadcast_enabled"), true);
  assertEquals(rebroadcast.includes("waiting_customer"), true);
  assertEquals(rebroadcast.includes("waiting_driver_final"), true);
  assertEquals(rebroadcast.includes("declined_customer_awaiting_driver"), true);
});

Deno.test("policy: legacy accept-trip cannot assign mid-negotiation", async () => {
  const acceptTrip = await read("functions/accept-trip/index.ts");
  assertEquals(acceptTrip.includes("BLOCKED_NEGOTIATION_USE_FARE_FINAL"), true);
  assertEquals(acceptTrip.includes("waiting_customer"), true);
  assertEquals(acceptTrip.includes("declined_customer_awaiting_driver"), true);
  assertEquals(acceptTrip.includes("waiting_driver_final"), true);
});

Deno.test("policy: expire-offers owns timeout; customer-negotiation-sync is read-only", async () => {
  const expire = await read("functions/expire-offers/index.ts");
  const sync = await read("functions/customer-negotiation-sync/index.ts");
  assertEquals(expire.includes("enterDriverSecondChanceAtOriginalFare"), true);
  assertEquals(expire.includes("finalizeNegotiationFailureAndRebroadcast"), true);
  assertEquals(sync.includes("enterDriverSecondChanceAtOriginalFare"), false);
  assertEquals(sync.includes("awaiting_timeout_owner"), true);
});

Deno.test("matrix: buildCustomerNegotiationView phases cover X/Y/Z ownership display", () => {
  const y = buildCustomerNegotiationView({
    offer: {
      id: "1",
      negotiation_status: "waiting_customer",
      driver_offer_fare: 728,
      customer_respond_by: "2026-12-13T12:00:25.000Z",
      offer_snapshot: {
        countdown_seconds: 25,
        preset_options: [
          { key: "cheaper", grossFarePence: 688, label: "Cheaper", order: 0, enabled: true },
          { key: "recommended", grossFarePence: 708, label: "Recommended", order: 1, enabled: true },
        ],
      },
    },
    originalFarePence: 638,
  });
  assertEquals(y?.phase, "waiting_customer");
  assertEquals(y?.driver_offer_pence, 728);
  assertEquals(y?.original_fare_pence, 638);
  // Chips are remaining presets excluding the Driver's selected £Y (may be empty
  // if snapshot presets are omitted); decision-maker flag is implied by phase.

  const x = buildCustomerNegotiationView({
    offer: {
      id: "1",
      negotiation_status: "declined_customer_awaiting_driver",
      driver_offer_fare: 728,
      grace_window_expires_at: "2026-12-13T12:00:50.000Z",
    },
    originalFarePence: 638,
  });
  assertEquals(x?.phase, "declined_customer_awaiting_driver");
  assertEquals(x?.original_fare_pence, 638);
  assertEquals(x?.remaining_options, []);

  const z = buildCustomerNegotiationView({
    offer: {
      id: "1",
      negotiation_status: "waiting_driver_final",
      driver_offer_fare: 728,
      customer_counter_fare: 708,
      driver_respond_by: "2026-12-13T12:01:00.000Z",
    },
    originalFarePence: 638,
  });
  assertEquals(z?.phase, "waiting_driver_final");
  assertEquals(z?.customer_counter_pence, 708);
  assertEquals(z?.remaining_options, []);
});
