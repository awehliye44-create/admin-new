import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import { isAccountEmailVerified } from "./onboardingLoginGuard.ts";
import {
  isValidOnboardingPhone,
  normalizeOnboardingPhone,
} from "./onboardingValidation.ts";
import { assertOtpPhoneCountryAllowed } from "./otpPhoneCountryPolicy.ts";
import { PHONE_CHANGE_ERROR, PHONE_CHANGE_ERROR_MESSAGES } from "./phoneChangeErrorCodes.ts";
import { assertPhoneAvailableForChange } from "./phoneChangeSsot.ts";

export type DriverPhoneOtpPurpose = "signup" | "change";

export const DRIVER_PHONE_OTP_BLOCK = {
  EMAIL_NOT_VERIFIED: "EMAIL_NOT_VERIFIED",
  ACCOUNT_NOT_ELIGIBLE: "ACCOUNT_NOT_ELIGIBLE",
  PHONE_INVALID: "PHONE_INVALID",
  PHONE_UNCHANGED: "PHONE_UNCHANGED",
  NO_PROFILE: "NO_PROFILE",
  /** Signup OTP not needed — Auth/driver phone already verified; client must resume. */
  PHONE_ALREADY_VERIFIED: "PHONE_ALREADY_VERIFIED",
} as const;

export type DriverPhoneOtpGuardResult =
  | { ok: true; normalizedPhone: string; alreadyVerified?: boolean }
  | { ok: false; code: string; message: string; httpStatus: number };

const ELIGIBLE_CHANGE_STATUSES = new Set([
  "pending",
  "pending_approval",
  "approved",
  "active",
]);

/**
 * Server gate for driver phone OTP send/verify.
 * Invariant: email must be verified before any phone OTP action.
 */
export async function assertDriverPhoneOtpAllowed(
  service: SupabaseClient,
  userId: string,
  purpose: DriverPhoneOtpPurpose,
  phoneRaw: string,
): Promise<DriverPhoneOtpGuardResult> {
  const normalizedPhone = normalizeOnboardingPhone(phoneRaw);
  if (!isValidOnboardingPhone(normalizedPhone)) {
    return {
      ok: false,
      code: PHONE_CHANGE_ERROR.INVALID_PHONE_FORMAT,
      message: PHONE_CHANGE_ERROR_MESSAGES.INVALID_PHONE_FORMAT,
      httpStatus: 400,
    };
  }

  const countryGuard = await assertOtpPhoneCountryAllowed(service, normalizedPhone);
  if (!countryGuard.ok) {
    return {
      ok: false,
      code: countryGuard.code,
      message: countryGuard.message,
      httpStatus: countryGuard.httpStatus,
    };
  }

  const { data: authLookup } = await service.auth.admin.getUserById(userId);
  const authUser = authLookup?.user;
  if (!authUser) {
    return {
      ok: false,
      code: DRIVER_PHONE_OTP_BLOCK.ACCOUNT_NOT_ELIGIBLE,
      message: "Session is invalid. Please sign in again.",
      httpStatus: 401,
    };
  }

  const emailVerified = await isAccountEmailVerified(
    service,
    userId,
    "driver",
    authUser.email_confirmed_at,
  );

  if (!emailVerified) {
    return {
      ok: false,
      code: DRIVER_PHONE_OTP_BLOCK.EMAIL_NOT_VERIFIED,
      message: "Verify your email before requesting a phone verification code.",
      httpStatus: 403,
    };
  }

  const { data: driver } = await service
    .from("drivers")
    .select("id, approval_status, driver_status, phone_verified, deleted_at")
    .eq("user_id", userId)
    .is("deleted_at", null)
    .order("updated_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (purpose === "signup") {
    const authPhone = normalizeOnboardingPhone(String(authUser.phone ?? ""));
    const authPhoneConfirmed = Boolean(authUser.phone_confirmed_at);
    // Verified Auth phone for this session — never mint another SMS; client resumes.
    if (authPhoneConfirmed && authPhone === normalizedPhone) {
      return {
        ok: true,
        normalizedPhone,
        alreadyVerified: true,
      };
    }
    if (driver) {
      const driverStatus = String(driver.driver_status ?? "").toLowerCase();
      if (driverStatus === "disabled" || driverStatus === "deleted") {
        return {
          ok: false,
          code: DRIVER_PHONE_OTP_BLOCK.ACCOUNT_NOT_ELIGIBLE,
          message: "Phone verification is not available for this account state.",
          httpStatus: 403,
        };
      }
      if (driver.phone_verified === true) {
        // Driver profile already verified — resume registration / documents, do not SMS.
        return {
          ok: true,
          normalizedPhone,
          alreadyVerified: true,
        };
      }
    }
    return { ok: true, normalizedPhone };
  }

  if (!driver) {
    return {
      ok: false,
      code: DRIVER_PHONE_OTP_BLOCK.NO_PROFILE,
      message: "Complete driver signup before changing your phone number.",
      httpStatus: 403,
    };
  }

  const currentAuthPhone = normalizeOnboardingPhone(String(authUser.phone ?? ""));

  if (purpose === "change") {
    const availability = await assertPhoneAvailableForChange(
      service,
      userId,
      "driver",
      normalizedPhone,
    );
    if (!availability.ok) {
      return {
        ok: false,
        code: availability.code,
        message: availability.message,
        httpStatus: availability.httpStatus,
      };
    }
  } else if (currentAuthPhone && currentAuthPhone === normalizedPhone) {
    return {
      ok: false,
      code: DRIVER_PHONE_OTP_BLOCK.PHONE_UNCHANGED,
      message: "This is already your current phone number.",
      httpStatus: 400,
    };
  }

  const approvalStatus = String(driver.approval_status ?? "").toLowerCase();
  if (!ELIGIBLE_CHANGE_STATUSES.has(approvalStatus)) {
    return {
      ok: false,
      code: DRIVER_PHONE_OTP_BLOCK.ACCOUNT_NOT_ELIGIBLE,
      message: "Phone verification is not available for this account state.",
      httpStatus: 403,
    };
  }

  return { ok: true, normalizedPhone };
}
