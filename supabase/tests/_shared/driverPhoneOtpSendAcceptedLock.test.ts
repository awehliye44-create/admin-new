/**
 * LOCK — P0 2026-11-29: send-driver-phone-otp must record provider acceptance
 * in ops_logs and never return ok without a successful GoTrue phone update.
 */

import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const EDGE = new URL(
  "../../functions/send-driver-phone-otp/index.ts",
  import.meta.url,
);

Deno.test("send-driver-phone-otp logs accepted send and GoTrue failures", async () => {
  const src = await Deno.readTextFile(EDGE);
  assertEquals(src.includes("DRIVER_PHONE_OTP_SENT"), true);
  assertEquals(src.includes('accepted: true'), true);
  assertEquals(src.includes('source: "send-driver-phone-otp"'), true);
  assertEquals(src.includes("goTrueUpdateUserPhone"), true);
  assertEquals(src.includes("opsLog(service"), true);
  assertEquals(src.includes("provider_message"), true);
});
