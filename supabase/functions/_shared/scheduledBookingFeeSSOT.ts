/**
 * Scheduled booking fee SSOT (platform-retained).
 *
 * Book now → always 0.
 * Book Schedule → fixed SA fee once when enabled + client capability + pence > 0.
 * ONECAB keeps the fee: in customer payable; out of commissionable base; out of driver net.
 */

export const SCHEDULED_BOOKING_FEE_CAPABILITY = "scheduled_booking_fee_v1";
export const SCHEDULED_BOOKING_FEE_LABEL = "Scheduled booking fee";

export type ScheduledBookingFeeServiceArea = {
  scheduled_booking_fee_enabled?: boolean | null;
  scheduled_booking_fee_pence?: number | null;
};

export type ResolveScheduledBookingFeeInput = {
  serviceArea: ScheduledBookingFeeServiceArea | null | undefined;
  isScheduled: boolean;
  clientSupportsFee: boolean;
};

export function parseScheduledBookingFeePence(raw: unknown): number | null {
  if (raw == null || raw === "") return null;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) return null;
    return raw;
  }
  const s = String(raw).trim();
  if (!/^\d+$/.test(s)) return null;
  const n = Number(s);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

export function validateScheduledBookingFeeConfig(input: {
  enabled: boolean;
  pence: unknown;
}): { ok: true; enabled: boolean; pence: number } | { ok: false; error: string } {
  const pence = parseScheduledBookingFeePence(input.pence);
  if (pence == null) {
    return { ok: false, error: "scheduled_booking_fee_pence must be a non-negative integer" };
  }
  if (input.enabled && pence <= 0) {
    return {
      ok: false,
      error: "scheduled_booking_fee_enabled requires scheduled_booking_fee_pence > 0",
    };
  }
  return {
    ok: true,
    enabled: input.enabled === true,
    pence: input.enabled === true ? pence : pence,
  };
}

export function clientSupportsScheduledBookingFee(
  raw: unknown,
  headers?: Headers | null,
): boolean {
  if (raw === true || raw === 1 || raw === "1" || raw === "true") return true;
  if (typeof raw === "string" && raw.trim() === SCHEDULED_BOOKING_FEE_CAPABILITY) {
    return true;
  }
  if (Array.isArray(raw)) {
    return raw.some((v) =>
      String(v).trim() === SCHEDULED_BOOKING_FEE_CAPABILITY || v === true
    );
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if (obj[SCHEDULED_BOOKING_FEE_CAPABILITY] === true) return true;
    if (obj.scheduled_booking_fee_v1 === true) return true;
    if (obj.supports_scheduled_booking_fee === true) return true;
  }
  const header =
    headers?.get("x-onecab-capabilities") ??
    headers?.get("x-onecab-capability") ??
    "";
  if (
    header
      .split(/[,\s]+/)
      .map((s) => s.trim())
      .includes(SCHEDULED_BOOKING_FEE_CAPABILITY)
  ) {
    return true;
  }
  return false;
}

export function isScheduledBookingMode(input: {
  bookingMode?: unknown;
  isScheduled?: unknown;
  when?: unknown;
  scheduledAt?: unknown;
}): boolean {
  if (input.isScheduled === true || input.isScheduled === 1 || input.isScheduled === "true") {
    return true;
  }
  const mode = String(input.bookingMode ?? "").trim().toLowerCase();
  if (mode === "scheduled" || mode === "schedule") return true;
  const when = String(input.when ?? "").trim().toUpperCase();
  if (when === "SCHEDULED") return true;
  if (input.scheduledAt != null && String(input.scheduledAt).trim() !== "") return true;
  return false;
}

/**
 * Authoritative fee resolver. Returns 0 unless every gate passes.
 */
export function resolveScheduledBookingFeePence(
  input: ResolveScheduledBookingFeeInput,
): number {
  if (!input.isScheduled) return 0;
  if (!input.clientSupportsFee) return 0;
  const sa = input.serviceArea;
  if (!sa || sa.scheduled_booking_fee_enabled !== true) return 0;
  const pence = parseScheduledBookingFeePence(sa.scheduled_booking_fee_pence);
  if (pence == null || pence <= 0) return 0;
  return pence;
}

export function scheduledBookingFeeFareDetailLine(pence: number): {
  label: string;
  amount: number;
  amount_pence: number;
} | null {
  const n = Math.max(0, Math.round(Number(pence) || 0));
  if (n <= 0) return null;
  return {
    label: SCHEDULED_BOOKING_FEE_LABEL,
    amount: n / 100,
    amount_pence: n,
  };
}
