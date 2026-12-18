/**
 * An existing guest checkout is handed back only to the same guest proven by a valid
 * signed booking token. A phone number typed into the request is never proof.
 */
export function canReopenGuestCheckout(args: {
  identityFromSignedToken: boolean;
  resolvedWaId: string;
  existingWaId: string;
}): boolean {
  if (!args.identityFromSignedToken) return false;
  if (!args.resolvedWaId || !args.existingWaId) return false;
  return args.resolvedWaId === args.existingWaId;
}
