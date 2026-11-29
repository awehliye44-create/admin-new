/**
 * #CUST-BOOK-1 — search TTL exhausts Searching before indefinite rebroadcast.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";
import {
  isCustomerSearchWindowExhausted,
  isStaleTripRebroadcastCandidate,
} from "../../functions/_shared/sweepExpiredOffers.ts";

Deno.test("#CUST-BOOK-1 TTL exhausted blocks rebroadcast", () => {
  const now = Date.parse("2026-11-29T06:40:00.000Z");
  assertEquals(
    isCustomerSearchWindowExhausted({
      searching_expires_at: "2026-11-29T06:35:40.365Z",
      nowMs: now,
    }),
    true,
  );
  assertEquals(
    isStaleTripRebroadcastCandidate({
      dispatch_status: "broadcasting",
      current_broadcast_round: 2,
      max_broadcast_rounds: 9,
      pending_offer_count: 0,
      max_existing_offer_round: 0,
      searching_expires_at: "2026-11-29T06:35:40.365Z",
      nowMs: now,
    }),
    false,
  );
});

Deno.test("#CUST-BOOK-1 within TTL still rebroadcasts mid-wave", () => {
  const now = Date.parse("2026-11-29T06:32:00.000Z");
  assertEquals(
    isCustomerSearchWindowExhausted({
      searching_expires_at: "2026-11-29T06:35:40.365Z",
      nowMs: now,
    }),
    false,
  );
  assertEquals(
    isStaleTripRebroadcastCandidate({
      dispatch_status: "broadcasting",
      current_broadcast_round: 2,
      max_broadcast_rounds: 9,
      pending_offer_count: 0,
      max_existing_offer_round: 2,
      searching_expires_at: "2026-11-29T06:35:40.365Z",
      nowMs: now,
    }),
    true,
  );
});
