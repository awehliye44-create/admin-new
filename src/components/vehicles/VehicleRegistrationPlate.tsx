/** Shared approved registration presentation; the stored value is never changed. */
export function VehicleRegistrationPlate({ registration }: { registration?: string | null }) {
  if (!registration?.trim() || registration.startsWith('DELETED-')) {
    return <span className="text-sm text-muted-foreground">{registration?.startsWith('DELETED-') ? 'Released' : 'Not recorded'}</span>;
  }

  return <span className="vehicle-registration-plate">{registration}</span>;
}