/**
 * Lock: personal_voucher is ONECAB-funded (settlement + consume + Admin create).
 *
 * Run: deno test --no-check --allow-read supabase/tests/_shared/personalVoucherPlatformFundedLock.test.ts
 * If this fails, fix the code — never delete or soften the lock.
 */
import { assertEquals, assertStringIncludes } from "https://deno.land/std@0.224.0/assert/mod.ts";
import { resolveLockedPromotionPence } from "../../functions/_shared/tripSettlement.ts";

const read = (rel: string) => Deno.readTextFile(new URL(rel, import.meta.url));

Deno.test("resolveLockedPromotionPence funds personal_voucher from voucher_discount_pence", () => {
  assertEquals(
    resolveLockedPromotionPence({
      discount_source: "personal_voucher",
      voucher_discount_pence: 500,
      offer_discount_pence: 999,
    }),
    500,
  );
  assertEquals(
    resolveLockedPromotionPence({
      discount_source: "global_offer",
      offer_discount_pence: 200,
      voucher_discount_pence: 500,
    }),
    200,
  );
  assertEquals(
    resolveLockedPromotionPence({
      discount_source: "personal_voucher",
      voucher_discount_pence: 0,
    }),
    0,
  );
});

Deno.test("bookingPostCommit consumes before stamp; create-ride strips discount if consume fails", async () => {
  const src = await read("../../functions/create-trip-after-payment/lib/bookingPostCommit.ts");
  assertStringIncludes(src, "consumePersonalVoucherForTrip");
  assertStringIncludes(src, 'phase: "before_stamp"');
  assertStringIncludes(src, "personal_voucher_consume_failed_no_stamp");
  assertStringIncludes(src, "sessionIntendedPersonalVoucher");
  const createRide = await read("../../functions/create-ride/index.ts");
  assertStringIncludes(createRide, "consumePersonalVoucherForTrip");
  assertStringIncludes(createRide, "VOUCHER_CONSUME_FAILED");
  assertStringIncludes(createRide, "voucher_discount_pence: 0");
});

Deno.test("repair-commissions freezes money on promoted trips (no historical recalculation)", async () => {
  const repair = await read("../../functions/repair-commissions/index.ts");
  assertStringIncludes(repair, "promoted_trip_money_frozen");
  assertStringIncludes(repair, "skipMoneyRewrite");
});

Deno.test("migration git-tracks voucher DDL/RLS + ledger-idempotent consume RPC", async () => {
  const sql = await read(
    "../../migrations/20270418120000_personal_voucher_platform_funded_settlement.sql",
  );
  assertStringIncludes(sql, "CREATE TABLE IF NOT EXISTS public.customer_personal_vouchers");
  assertStringIncludes(sql, "customer_personal_vouchers_admin_all");
  assertStringIncludes(sql, "CREATE OR REPLACE FUNCTION public.consume_personal_voucher");
  assertStringIncludes(sql, "last_redeemed_trip_id");
  // last_redeemed_trip_id alone is insufficient after multi-use later trips —
  // permanent per-trip idempotency requires the redemption ledger.
  assertStringIncludes(sql, "CREATE TABLE IF NOT EXISTS public.personal_voucher_redemptions");
  assertStringIncludes(sql, "PRIMARY KEY (voucher_id, trip_id)");
  assertStringIncludes(sql, "FROM public.personal_voucher_redemptions");
  assertStringIncludes(sql, "FOR UPDATE");
  assertStringIncludes(sql, "stamp_platform_promotion_subsidy");
  // Forward-only: no UPDATE of historical trip money columns.
  assertEquals(/\bUPDATE\s+public\.trips\b/i.test(sql), false);
});

Deno.test("repair-commissions + force_complete use trip-row promo SSOT (not payable-only)", async () => {
  const repair = await read("../../functions/repair-commissions/index.ts");
  assertStringIncludes(repair, "calculateTripSettlementFromTripRow");
  assertStringIncludes(repair, "voucher_discount_pence");
  assertStringIncludes(repair, "promo_settlement_evidence_missing");
  const force = await read("../../functions/admin-trip-action/index.ts");
  assertStringIncludes(force, "calculateTripSettlementFromTripRow");
  assertStringIncludes(force, "PRE_PROMOTION_FARE_EVIDENCE_MISSING");
});

Deno.test("Admin create uses Edge service_role path (not direct client insert)", async () => {
  const dialog = await Deno.readTextFile(
    new URL("../../../src/components/riders/PersonalVoucherDialog.tsx", import.meta.url),
  );
  assertStringIncludes(dialog, "admin-create-personal-voucher");
  assertEquals(dialog.includes(".from('customer_personal_vouchers').insert"), false);
  const edge = await read("../../functions/admin-create-personal-voucher/index.ts");
  assertStringIncludes(edge, "requireAdminOrService");
  assertStringIncludes(edge, 'from("customer_personal_vouchers")');
});
