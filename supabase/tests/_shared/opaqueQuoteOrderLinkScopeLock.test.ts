/**
 * P0 lock — opaqueQuote must be declared OUTSIDE the order-create try/catch so
 * the post-order payment-session link can re-stamp booking_payment_quote_id.
 *
 * Regression (2026-12-17 Rank 1): order-link metadata used opaqueQuote?.id while
 * `let opaqueQuote` lived inside the try that closes before post-order upsert →
 * ReferenceError "opaqueQuote is not defined" on every Book (session
 * 93da5b10… / post_order_exception). Same bug class as advanceWindowValidatedAt
 * (advanceWindowPreauthScopeLock.test.ts).
 *
 * Static "string present" locks on settle/#89D do not execute this path — this
 * file asserts hoist order + post-order upsert references + runtime scope.
 */
import { assert, assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const SRC = Deno.readTextFileSync(
  new URL("../../functions/_shared/revolutPreauth.ts", import.meta.url).pathname,
);

function sliceFn(): string {
  const start = SRC.indexOf("export async function createRevolutPreauthResponse");
  assert(start >= 0, "createRevolutPreauthResponse missing");
  return SRC.slice(start);
}

Deno.test("opaqueQuote is declared before the order-create try (hoist)", () => {
  const fn = sliceFn();
  const declAt = fn.indexOf("let opaqueQuote: BookingPaymentQuoteRow | null = null;");
  const tryAt = fn.indexOf(
    "// Defense in depth: never create a NEW Revolut order without a canonical snapshot.",
  );
  assert(declAt >= 0, "outer opaqueQuote declaration missing");
  assert(tryAt >= 0, "order-create try marker missing");
  assert(
    declAt < tryAt,
    "opaqueQuote must be hoisted above the order-create try (post-order link is outside that try)",
  );
});

Deno.test("order-create try must not redeclare opaqueQuote with let", () => {
  const fn = sliceFn();
  const tryAt = fn.indexOf(
    "// Defense in depth: never create a NEW Revolut order without a canonical snapshot.",
  );
  const orderCreatedLog = fn.indexOf('logStep("Revolut order created"');
  assert(tryAt >= 0 && orderCreatedLog > tryAt, "order-create span missing");
  const tryBody = fn.slice(tryAt, orderCreatedLog);
  assertEquals(
    tryBody.includes("let opaqueQuote"),
    false,
    "inner `let opaqueQuote` shadows/scopes away the post-order order-link upsert",
  );
  // Assignment inside try is fine (and required).
  assert(
    tryBody.includes("opaqueQuote = null") || tryBody.includes("opaqueQuote ="),
    "try body should assign opaqueQuote (not declare a new binding)",
  );
});

Deno.test("post-order session link re-stamps booking_payment_quote_id from opaqueQuote", () => {
  const fn = sliceFn();
  const orderCreatedLog = fn.indexOf('logStep("Revolut order created"');
  assert(orderCreatedLog >= 0, "Revolut order created log missing");
  const after = fn.slice(orderCreatedLog);
  const upsertAt = after.indexOf("upsertPaymentSessionPending");
  assert(upsertAt >= 0, "post-order upsertPaymentSessionPending missing");
  const upsertBlock = after.slice(upsertAt, upsertAt + 1200);
  assertEquals(upsertBlock.includes("providerOrderId: order.id"), true);
  assert(
    upsertBlock.includes("booking_payment_quote_id: opaqueQuote?.id") ||
      upsertBlock.includes("booking_payment_quote_id: opaqueQuote?.id ?? null"),
    "order-link metadata must re-stamp booking_payment_quote_id from opaqueQuote",
  );
});

Deno.test("runtime scope: try-block let opaqueQuote is invisible after catch (bug class)", () => {
  let threw = false;
  let message = "";
  try {
    // deno-lint-ignore no-new-func
    const boom = new Function(`
      let order = { id: "ord" };
      try {
        let opaqueQuote = { id: "quote-1" };
        order = { id: "ord-created" };
      } catch (_e) {}
      // Mirrors post-order order-link metadata outside the try:
      void opaqueQuote?.id;
      return order;
    `);
    boom();
  } catch (e) {
    threw = true;
    message = e instanceof Error ? e.message : String(e);
  }
  assertEquals(threw, true);
  assert(
    message.includes("opaqueQuote is not defined") || message.includes("opaqueQuote"),
    `expected ReferenceError for opaqueQuote, got: ${message}`,
  );
});

Deno.test("runtime scope: hoisted opaqueQuote is visible on order-link path (required fix)", () => {
  // deno-lint-ignore no-new-func
  const ok = new Function(`
    let order = { id: "ord" };
    let opaqueQuote = null;
    try {
      opaqueQuote = { id: "quote-hoisted" };
      order = { id: "ord-created" };
    } catch (_e) {}
    return {
      orderId: order.id,
      booking_payment_quote_id: opaqueQuote?.id ?? null,
    };
  `)() as { orderId: string; booking_payment_quote_id: string | null };
  assertEquals(ok.orderId, "ord-created");
  assertEquals(ok.booking_payment_quote_id, "quote-hoisted");
});
