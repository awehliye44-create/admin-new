/**
 * Signup OTP for an already-verified Auth/driver phone must return
 * already_verified (resume) — never a hard ACCOUNT_NOT_ELIGIBLE trap.
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/mod.ts";

const policyPath = new URL(
  "../../functions/_shared/driverPhoneOtpPolicy.ts",
  import.meta.url,
);
const sendPath = new URL(
  "../../functions/send-driver-phone-otp/index.ts",
  import.meta.url,
);

Deno.test("driver phone OTP policy exposes PHONE_ALREADY_VERIFIED / alreadyVerified", async () => {
  const policy = await Deno.readTextFile(policyPath);
  assertEquals(policy.includes("PHONE_ALREADY_VERIFIED"), true);
  assertEquals(policy.includes("alreadyVerified: true"), true);
  assertEquals(policy.includes("authPhoneConfirmed"), true);
  // Must not hard-block verified driver phone as ACCOUNT_NOT_ELIGIBLE only.
  assertEquals(
    /driver\.phone_verified === true[\s\S]*ACCOUNT_NOT_ELIGIBLE[\s\S]*Phone is already verified/
      .test(policy),
    false,
  );
});

Deno.test("send-driver-phone-otp short-circuits already_verified without SMS", async () => {
  const send = await Deno.readTextFile(sendPath);
  assertEquals(send.includes("DRIVER_PHONE_OTP_ALREADY_VERIFIED"), true);
  assertEquals(send.includes("already_verified: true"), true);
  assertEquals(send.includes('code: "PHONE_ALREADY_VERIFIED"'), true);
});
