import { useQuery } from '@tanstack/react-query';
import { AlertTriangle, Loader2, ShieldCheck } from 'lucide-react';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Label } from '@/components/ui/label';
import { fetchTripLicensingDetails } from '@/lib/tripLicensingRegister';

export function TripLicensingDetails({ tripId }: { tripId: string }) {
  const query = useQuery({
    queryKey: ['trip-licensing-details', tripId],
    queryFn: () => fetchTripLicensingDetails(tripId),
    staleTime: 60_000,
  });

  return (
    <section className="space-y-2" aria-labelledby="trip-licensing-heading">
      <h4 id="trip-licensing-heading" className="text-sm font-semibold flex items-center gap-2">
        <ShieldCheck className="h-4 w-4" />
        Operator licensing
      </h4>
      <div className="bg-muted/50 rounded-lg p-3 text-sm">
        {query.isLoading ? (
          <div className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="h-4 w-4 animate-spin" />
            Loading preserved licensing details…
          </div>
        ) : query.isError ? (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Licensing details failed to load</AlertTitle>
            <AlertDescription className="space-y-2">
              <p>{query.error.message}</p>
              <Button variant="outline" size="sm" onClick={() => void query.refetch()}>Retry</Button>
            </AlertDescription>
          </Alert>
        ) : query.data ? (
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            <div>
              <Label className="text-xs text-muted-foreground">Vehicle registration</Label>
              <p className="mt-1">
                {query.data.vehicle_registration ? (
                  <span className="vehicle-registration-plate">{query.data.vehicle_registration}</span>
                ) : (
                  <span className="font-medium text-muted-foreground">Not recorded</span>
                )}
              </p>
            </div>
            <div>
              <Label className="text-xs text-muted-foreground">Licensing council</Label>
              <p className="font-medium">{query.data.licensing_council || 'Not recorded'}</p>
            </div>
            <div className="sm:col-span-2">
              <Label className="text-xs text-muted-foreground">Council verification</Label>
              <div className="mt-1">
                <Badge variant={query.data.council_verification === 'Verified' ? 'secondary' : 'outline'}>
                  {query.data.council_verification}
                </Badge>
              </div>
            </div>
          </div>
        ) : null}
      </div>
    </section>
  );
}
