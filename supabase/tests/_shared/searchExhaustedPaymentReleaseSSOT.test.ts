/**
 * #CUST-BOOK — durable search-exhausted release stamp.
 * Run: deno test --allow-read --no-check \
 *   supabase/tests/_shared/searchExhaustedPaymentReleaseSSOT.test.ts
 */
import {
  assertEquals,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  SEARCH_EXHAUSTED_RELEASE_REASON,
  SEARCH_EXHAUSTED_STAMP_KEYS,
  buildSearchExhaustedDispositionKey,
  mergeSearchExhaustedReleaseStamp,
} from "../../functions/_shared/searchExhaustedPaymentReleaseSSOT.ts";

const notify = await Deno.readTextFile(
  new URL("../../functions/_shared/customerTripLifecycleNotify.ts", import.meta.url),
);
const mig = await Deno.readTextFile(
  new URL(
    "../../migrations/20270305320000_cust_book_search_exhausted_release_stamp.sql",
    import.meta.url,
  ),
);
const sweep = await Deno.readTextFile(
  new URL("../../functions/sweep-revolut-stale-holds/index.ts", import.meta.url),
);

Deno.test("stamp merge is idempotent for ordered sessions", () => {
  const first = mergeSearchExhaustedReleaseStamp(null, {
    tripId: "t1",
    nowIso: "2026-11-29T12:00:00.000Z",
    hasProviderOrderId: true,
  });
  assertEquals(first.alreadyStamped, false);
  assertEquals(first.nullOrder, false);
  assertEquals(
    first.metadata[SEARCH_EXHAUSTED_STAMP_KEYS.pending],
    true,
  );
  assertEquals(
    first.metadata[SEARCH_EXHAUSTED_STAMP_KEYS.reason],
    SEARCH_EXHAUSTED_RELEASE_REASON,
  );
  assertEquals(
    first.metadata[SEARCH_EXHAUSTED_STAMP_KEYS.dispositionKey],
    buildSearchExhaustedDispositionKey("t1"),
  );

  const second = mergeSearchExhaustedReleaseStamp(first.metadata, {
    tripId: "t1",
    nowIso: "2026-11-29T12:05:00.000Z",
    hasProviderOrderId: true,
  });
  assertEquals(second.alreadyStamped, true);
  assertEquals(
    second.metadata[SEARCH_EXHAUSTED_STAMP_KEYS.enqueuedAt],
    "2026-11-29T12:00:00.000Z",
  );
});

Deno.test("null-order sessions get visibility flag — never pending dispose stamp", () => {
  const merged = mergeSearchExhaustedReleaseStamp(
    { smoke: true },
    {
      tripId: "t2",
      nowIso: "2026-11-29T12:00:00.000Z",
      hasProviderOrderId: false,
    },
  );
  assertEquals(merged.nullOrder, true);
  assertEquals(
    merged.metadata[SEARCH_EXHAUSTED_STAMP_KEYS.nullOrderFlag],
    true,
  );
  assertEquals(
    merged.metadata[SEARCH_EXHAUSTED_STAMP_KEYS.pending],
    undefined,
  );
});

Deno.test("expire helper stamps then kicks dispose without awaiting notify on Revolut", () => {
  assertStringIncludes(notify, "stampSearchExhaustedReleaseIntent");
  assertStringIncludes(notify, "kickSearchExhaustedReleaseDispose");
  assertStringIncludes(notify, "Async kick");
  // Notify still present after stamp path.
  assertStringIncludes(notify, "notifyCustomerTripLifecycle");
});

Deno.test("SQL expire stamps release intent in same function as trip terminalization", () => {
  assertStringIncludes(mig, "search_exhausted_release_enqueued_at");
  assertStringIncludes(mig, "terminal_disposition_pending");
  assertStringIncludes(mig, "authorised_without_provider_order");
  assertStringIncludes(mig, "prevent_authorised_without_provider_order");
});

Deno.test("sweep remains recovery for AUTHORISED terminal holds", () => {
  assertStringIncludes(sweep, "disposeTerminalTripPayment");
  assertStringIncludes(sweep, "terminal_disposition_pending");
  assertStringIncludes(sweep, "AUTHORISED");
});

Deno.test("crash window: SQL stamp is inside expire before notify/dispose kick", () => {
  // RPC expire stamps in-DB; Edge then re-stamps + kicks async; notify after.
  assertStringIncludes(mig, "IF v_expired THEN");
  assertStringIncludes(mig, "search_exhausted_release_enqueued_at");
  const stampIdx = notify.indexOf("stampSearchExhaustedReleaseIntent");
  const kickIdx = notify.indexOf("kickSearchExhaustedReleaseDispose");
  const notifyIdx = notify.indexOf('event: "trip_cancelled"');
  assertEquals(stampIdx > 0, true);
  assertEquals(kickIdx > stampIdx, true);
  assertEquals(notifyIdx > kickIdx, true);
});

Deno.test("dispose kick is fire-and-forget — never awaits Revolut", () => {
  const ssot = Deno.readTextFileSync(
    new URL("../../functions/_shared/searchExhaustedPaymentReleaseSSOT.ts", import.meta.url),
  );
  assertStringIncludes(ssot, "void disposeTerminalTripPayment");
  assertStringIncludes(ssot, "sweep recovers");
});
