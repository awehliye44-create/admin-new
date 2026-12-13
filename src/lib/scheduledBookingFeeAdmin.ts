/** Admin validation for Scheduled booking fee (mirrors Edge SSOT). */

export function poundsToScheduledFeePence(raw: string): number | null {
  const t = raw.trim();
  if (!t) return 0;
  if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
  const pounds = Number(t);
  if (!Number.isFinite(pounds) || pounds < 0) return null;
  return Math.round(pounds * 100);
}

export function scheduledFeePenceToPoundsInput(pence: number): string {
  const n = Math.max(0, Math.round(Number(pence) || 0));
  return (n / 100).toFixed(2);
}

export function validateScheduledBookingFeeAdmin(input: {
  enabled: boolean;
  poundsText: string;
}): { ok: true; enabled: boolean; pence: number } | { ok: false; error: string } {
  const pence = poundsToScheduledFeePence(input.poundsText);
  if (pence == null) {
    return { ok: false, error: "Enter a valid non-negative amount (e.g. 1.50)" };
  }
  if (input.enabled && pence <= 0) {
    return { ok: false, error: "Enable Scheduled booking fee only with an amount greater than £0.00" };
  }
  return { ok: true, enabled: input.enabled === true, pence };
}
