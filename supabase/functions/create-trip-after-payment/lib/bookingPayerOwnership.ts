/**
 * A booking may only be created from a payment whose recorded payer is the caller.
 * Fails closed: a payment with no recorded payer, or any recorded payer that differs, is refused.
 */
export function resolveBookingPayerOwnership(args: {
  callerUserId: string;
  orderPayerUserId: string;
  sessionPayerUserId: string;
}): { ok: true } | { ok: false; reason: "payer_unrecorded" | "payer_mismatch" } {
  const recorded = [args.orderPayerUserId, args.sessionPayerUserId].filter((id) => id.length > 0);
  if (recorded.length === 0) return { ok: false, reason: "payer_unrecorded" };
  if (recorded.some((id) => id !== args.callerUserId)) return { ok: false, reason: "payer_mismatch" };
  return { ok: true };
}
