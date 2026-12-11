import { assert } from "https://deno.land/std@0.224.0/assert/mod.ts";

Deno.test("P0 booking latency: create-trip-after-payment runs independent pre-flight gates in Promise.all with preserved error precedence", async () => {
  const src = await Deno.readTextFile(
    new URL("../../functions/create-trip-after-payment/index.ts", import.meta.url),
  );

  const parallelIdx = src.indexOf(
    "const [identityGate, saFinancialResult, preloadedCustomerGateway] = await Promise.all([",
  );
  const identityErrIdx = src.indexOf("if (!identityGate.ok)");
  const saErrIdx = src.indexOf("if (saFinancialErr)");
  const pairingIdx = src.indexOf("if (!saPairing.ok)");
  const gwCheckIdx = src.indexOf("const customerGatewayCheck = assertGatewayExecutable(");

  assert(parallelIdx > 0, "expected Promise.all for independent pre-flight booking reads");
  assert(identityErrIdx > parallelIdx, "identityGate error must be checked after Promise.all");
  assert(saErrIdx > identityErrIdx, "service_area financial error checked after identityGate");
  assert(pairingIdx > saErrIdx, "service_area financial pairing checked after saFinancialErr");
  assert(gwCheckIdx > pairingIdx, "customer gateway executability checked after financial policy checks");
});

Deno.test("P0 driver accept latency: accept-offer folds holdTrip negotiation lookup into preRpcTasks Promise.all while keeping NEGOTIATION_HELD check first", async () => {
  const src = await Deno.readTextFile(
    new URL("../../functions/accept-offer/index.ts", import.meta.url),
  );

  const preRpcStart = src.indexOf('perf.mark("pre_rpc_parallel_start")');
  const tasksIdx = src.indexOf("const preRpcTasks:");
  const holdTripSelectIdx = src.indexOf(
    '"status, negotiation_owner_driver_id, passenger_id, estimated_duration_minutes, dropoff_latitude, dropoff_longitude, pickup_latitude, pickup_longitude"',
  );
  const promiseAllIdx = src.indexOf("] = await Promise.all(preRpcTasks);");
  const negHeldIdx = src.indexOf("BLOCKED_NEGOTIATION_HELD");
  const activeTripGuardIdx = src.indexOf("if (\n      activeTripId &&");

  assert(preRpcStart > 0 && tasksIdx > preRpcStart, "expected preRpcTasks after pre_rpc_parallel_start");
  assert(
    holdTripSelectIdx > tasksIdx && holdTripSelectIdx < promiseAllIdx,
    "holdTrip lookup must run inside preRpcTasks Promise.all (never serial before it)",
  );
  assert(
    negHeldIdx > promiseAllIdx && negHeldIdx < activeTripGuardIdx,
    "NEGOTIATION_HELD check must execute immediately after Promise.all and before activeTripId/RPC",
  );
});
