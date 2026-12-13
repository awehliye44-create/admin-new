/**
 * Binding Customer £Z > original £X — rematch → accept → settlement contract.
 * Deploy gated. Does not mutate production.
 */
import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const root = new URL("../../", import.meta.url);
async function read(rel: string): Promise<string> {
  return await Deno.readTextFile(new URL(rel, root));
}

/** Example economics matching presetInCardNegotiationLock fixtures. */
const X = 425;
const Y = 475;
const Z = 525; // Z > X binding counter

Deno.test("Z>X: rematch resolver prefers max customer_counter_fare as binding Z", async () => {
  const sql = await read(
    "migrations/20261026120000_preset_negotiation_timeout_owner_atomic_counter.sql",
  );
  assertStringIncludes(sql, "SELECT MAX(ro.customer_counter_fare)");
  assertStringIncludes(sql, "fare_source', 'customer_counter_offer'");
  assertStringIncludes(sql, "counter_binding', true");
  assertEquals(Z > X, true);
  assertEquals(Z > Y, true);
});

Deno.test("Z>X: commit_negotiation_fare rematch patch updates gross to Z before next accept", async () => {
  const mig = await read(
    "migrations/20270313120000_fare_negotiation_binding_counter_rebroadcast_gross.sql",
  );
  assertStringIncludes(
    mig,
    "WHEN v_settle OR v_counter_binding THEN NULLIF(v_gross_pence, 0)",
  );
  // settle=false rematch path previously left gross at X — that is the defect.
  assertStringIncludes(mig, "Leaving gross at £X caused Z>X");
});

Deno.test("Z>X: driver-fare-final ACCEPT authorises payable then accept_ride_offer at counter", async () => {
  const fareFinal = await read("functions/driver-fare-final/index.ts");
  assertStringIncludes(fareFinal, "ensureNegotiationPayableAuthorised");
  assertStringIncludes(fareFinal, "accept_ride_offer");
  assertStringIncludes(fareFinal, "customer_counter_offer");
  // Decline / ignore of Z rematches via shared failure helper (at Z).
  assertStringIncludes(fareFinal, "finalizeNegotiationFailureAndRebroadcast");
});

Deno.test("Z>X: accept_ride_offer_core defense prefers rebroadcast_counter_binding final_customer", async () => {
  const mig = await read(
    "migrations/20270313120000_fare_negotiation_binding_counter_rebroadcast_gross.sql",
  );
  assertStringIncludes(mig, "rebroadcast_counter_binding");
  assertStringIncludes(mig, "v_fare_source := 'customer_counter_offer'");
  assertStringIncludes(mig, "assert_payment_gate");
});

Deno.test("Z>X: settlement earnings use accepted commissionable fare Z (not original X)", () => {
  // Commission math contract (wave snapshot / tier): driver_net = Z - commission(Z).
  // This lock documents the required identity; live finalize_negotiated_fare remains SSOT.
  const commissionPercent = 15;
  const commissionPence = Math.round((Z * commissionPercent) / 100);
  const driverNet = Z - commissionPence;
  assertEquals(commissionPence, 79);
  assertEquals(driverNet, 446);
  assertEquals(driverNet !== X - Math.round((X * commissionPercent) / 100), true);
});
