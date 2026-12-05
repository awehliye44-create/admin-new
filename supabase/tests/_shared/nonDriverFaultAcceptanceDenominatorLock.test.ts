/**
 * LOCK — Technical presentation/delivery misses must not dilute acceptance %.
 * MK-261205-003 follow-up from exclusion/reliability audit.
 *
 * If these fail, fix the code — never delete or soften the lock.
 */
import {
  assert,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

Deno.test("get_driver_standards migration excludes non_driver_fault from denom", async () => {
  const standards = await Deno.readTextFile(
    new URL(
      "../../migrations/20270310150000_non_driver_fault_acceptance_denominator.sql",
      import.meta.url,
    ),
  );
  assertStringIncludes(standards, "get_driver_standards");
  assertStringIncludes(standards, "non_driver_fault");
  assertStringIncludes(
    standards,
    "COALESCE(ro.delivery_trace->>'non_driver_fault', 'false') IS DISTINCT FROM 'true'",
  );

  const expire = await Deno.readTextFile(
    new URL(
      "../../migrations/20270310151000_expire_stale_offers_non_driver_fault.sql",
      import.meta.url,
    ),
  );
  assertStringIncludes(expire, "expire_stale_offers");
  assertStringIncludes(expire, "awaiting_activation_accept");
  assertStringIncludes(expire, "responded_at_suppressed");
  assert(
    expire.includes("WHEN ro.ack_at IS NULL AND ro.delivered_at IS NULL THEN NULL"),
  );
});

Deno.test("auto-dispatch ranking skips non_driver_fault offer history", async () => {
  const src = await Deno.readTextFile(
    new URL("../../functions/auto-dispatch/index.ts", import.meta.url),
  );
  assertStringIncludes(src, "delivery_trace");
  assertStringIncludes(src, "non_driver_fault");
  assertStringIncludes(src, "MK-261205-003");
});

Deno.test("exclusive rescue stamps non_driver_fault when never presented", async () => {
  const src = await Deno.readTextFile(
    new URL(
      "../../functions/_shared/scheduledActivationExclusiveRescue.ts",
      import.meta.url,
    ),
  );
  assertStringIncludes(src, "activation_presentation_miss");
  assertStringIncludes(src, "non_driver_fault: true");
  assertStringIncludes(src, "if (!offerPresented)");
});
