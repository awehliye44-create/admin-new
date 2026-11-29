/**
 * #CUST-PAY — AUTHORISED requires provider_order_id (forward invariant).
 * Historical Aug-2026 smoke rows remain read-only; never fabricate order ids.
 */
import {
  assertStringIncludes,
  assertEquals,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const mig = await Deno.readTextFile(
  new URL(
    "../../migrations/20270305320000_cust_book_search_exhausted_release_stamp.sql",
    import.meta.url,
  ),
);
const ssot = await Deno.readTextFile(
  new URL("../../functions/_shared/paymentSessionSSOT.ts", import.meta.url),
);
const sweep = await Deno.readTextFile(
  new URL("../../functions/sweep-revolut-stale-holds/index.ts", import.meta.url),
);

Deno.test("SQL trigger blocks AUTHORISED without provider_order_id", () => {
  assertStringIncludes(mig, "prevent_authorised_without_provider_order");
  assertStringIncludes(
    mig,
    "AUTHORISED payment_session % requires provider_order_id",
  );
  assertStringIncludes(
    mig,
    "BEFORE INSERT OR UPDATE OF provider_state, provider_order_id",
  );
});

Deno.test("markPaymentSessionAuthorised rejects empty provider order id", () => {
  assertStringIncludes(
    ssot,
    "AUTHORISED payment_session requires provider_order_id",
  );
  const idx = ssot.indexOf("export async function markPaymentSessionAuthorised");
  const end = ssot.indexOf("export async function markPaymentSessionCheckoutOpen", idx);
  const body = ssot.slice(idx, end > idx ? end : idx + 2000);
  assertEquals(body.includes('provider_state: "AUTHORISED"'), true);
  assertEquals(body.includes("if (!orderId)"), true);
});

Deno.test("sweep surfaces authorised_without_provider_order for monitoring", () => {
  assertStringIncludes(sweep, "authorised_without_provider_order");
  assertStringIncludes(sweep, "monitor_only_no_provider_order");
  assertStringIncludes(sweep, '.is("provider_order_id", null)');
});
