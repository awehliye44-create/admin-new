export function canAccessCorporateInvoice(
  trip: { corporate_account_id?: string | null } | null,
  membershipConfirmed: boolean,
): boolean {
  return Boolean(trip?.corporate_account_id) && membershipConfirmed === true;
}