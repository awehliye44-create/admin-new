import { useMemo, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { endOfDay, format, parseISO, startOfDay, subMonths } from 'date-fns';
import { AlertTriangle, Download, Loader2, Search } from 'lucide-react';
import { toast } from 'sonner';
import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import {
  bookingRegisterFilename,
  deliverBookingRegisterCsv,
  fetchBookingRegister,
  fetchBookingRegisterCouncils,
} from '@/lib/tripLicensingRegister';

const PREVIEW_LIMIT = 50;

type RegisterFilters = { start: string; end: string; council: string };

function defaultStart(): string {
  return format(subMonths(new Date(), 12), 'yyyy-MM-dd');
}

function defaultEnd(): string {
  return format(new Date(), 'yyyy-MM-dd');
}

function displayDate(value: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '—' : format(parsed, 'dd MMM yyyy, HH:mm');
}

export function BookingRegisterDialog({ open, onOpenChange }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [start, setStart] = useState(defaultStart);
  const [end, setEnd] = useState(defaultEnd);
  const [council, setCouncil] = useState('all');
  const [filters, setFilters] = useState<RegisterFilters>({
    start: defaultStart(),
    end: defaultEnd(),
    council: 'all',
  });
  const [exporting, setExporting] = useState(false);

  const councilsQuery = useQuery({
    queryKey: ['booking-register-councils'],
    queryFn: fetchBookingRegisterCouncils,
    enabled: open,
    staleTime: 5 * 60_000,
  });

  const range = useMemo(() => ({
    start: startOfDay(parseISO(filters.start)).toISOString(),
    end: endOfDay(parseISO(filters.end)).toISOString(),
  }), [filters.start, filters.end]);

  const registerQuery = useQuery({
    queryKey: ['booking-register', filters.start, filters.end, filters.council],
    queryFn: () => fetchBookingRegister({
      start: range.start,
      end: range.end,
      council: filters.council === 'all' ? null : filters.council,
    }),
    enabled: open,
    staleTime: 30_000,
  });

  const rows = registerQuery.data ?? [];
  const previewRows = rows.slice(0, PREVIEW_LIMIT);

  const retrieve = () => {
    if (!start || !end || parseISO(start) > parseISO(end)) {
      toast.error('Choose a valid booking date range');
      return;
    }
    const next = { start, end, council };
    if (next.start === filters.start && next.end === filters.end && next.council === filters.council) {
      void registerQuery.refetch();
    } else {
      setFilters(next);
    }
  };

  const exportCsv = async () => {
    if (rows.length === 0) return;
    setExporting(true);
    try {
      const outcome = await deliverBookingRegisterCsv(
        bookingRegisterFilename(filters.start, filters.end, filters.council === 'all' ? null : filters.council),
        rows,
      );
      if (outcome !== 'cancelled') {
        toast.success(`${rows.length} booking record${rows.length === 1 ? '' : 's'} ${outcome === 'shared' ? 'shared' : 'exported'}`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Booking register export failed');
    } finally {
      setExporting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-6xl max-h-[90vh] overflow-y-auto">
        <DialogHeader>
          <DialogTitle>Booking register</DialogTitle>
          <DialogDescription>
            Retrieve and export completed, cancelled and unfulfilled bookings by record date and licensing council.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 md:grid-cols-[1fr_1fr_1.5fr_auto] gap-3 items-end">
          <div className="space-y-1.5">
            <Label htmlFor="register-from">From date</Label>
            <Input id="register-from" type="date" value={start} max={end || undefined} onChange={(event) => setStart(event.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="register-to">To date</Label>
            <Input id="register-to" type="date" value={end} min={start || undefined} onChange={(event) => setEnd(event.target.value)} />
          </div>
          <div className="space-y-1.5">
            <Label>Licensing council</Label>
            <Select value={council} onValueChange={setCouncil}>
              <SelectTrigger aria-label="Licensing council filter">
                <SelectValue placeholder="All councils" />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All councils</SelectItem>
                {(councilsQuery.data ?? []).map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <Button onClick={retrieve} disabled={registerQuery.isFetching}>
            {registerQuery.isFetching ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Search className="h-4 w-4 mr-2" />}
            Retrieve records
          </Button>
        </div>

        {councilsQuery.isError ? (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Council choices failed to load</AlertTitle>
            <AlertDescription>{councilsQuery.error.message}</AlertDescription>
          </Alert>
        ) : null}

        {registerQuery.isError ? (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Booking register failed to load</AlertTitle>
            <AlertDescription className="space-y-2">
              <p>{registerQuery.error.message}</p>
              <Button variant="outline" size="sm" onClick={() => void registerQuery.refetch()}>Retry</Button>
            </AlertDescription>
          </Alert>
        ) : registerQuery.isLoading ? (
          <div className="flex justify-center py-12"><Loader2 className="h-6 w-6 animate-spin text-primary" /></div>
        ) : rows.length === 0 ? (
          <div className="py-10 text-center text-muted-foreground">No booking records match these filters.</div>
        ) : (
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-3 text-sm text-muted-foreground">
              <span>{rows.length} record{rows.length === 1 ? '' : 's'} found</span>
              {rows.length > PREVIEW_LIMIT ? <span>Previewing the first {PREVIEW_LIMIT}; the CSV includes all {rows.length}.</span> : null}
            </div>
            <div className="rounded-md border overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Booking</TableHead>
                    <TableHead>Record date</TableHead>
                    <TableHead>Passenger</TableHead>
                    <TableHead>Driver</TableHead>
                    <TableHead>Vehicle registration</TableHead>
                    <TableHead>Licensing council</TableHead>
                    <TableHead>Verification</TableHead>
                    <TableHead>Status</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {previewRows.map((row) => (
                    <TableRow key={row.trip_id}>
                      <TableCell className="font-mono text-xs">{row.booking_reference}</TableCell>
                      <TableCell className="whitespace-nowrap">{displayDate(row.record_date)}</TableCell>
                      <TableCell>{row.passenger_name || 'Not recorded'}</TableCell>
                      <TableCell>{row.driver_name || row.driver_code || 'Not recorded'}</TableCell>
                      <TableCell className="font-medium">{row.vehicle_registration || 'Not recorded'}</TableCell>
                      <TableCell>{row.licensing_council || 'Not recorded'}</TableCell>
                      <TableCell><Badge variant={row.council_verification === 'Verified' ? 'secondary' : 'outline'}>{row.council_verification}</Badge></TableCell>
                      <TableCell className="capitalize">{row.status?.replace(/_/g, ' ') || 'Not recorded'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
          <Button onClick={() => void exportCsv()} disabled={rows.length === 0 || exporting || registerQuery.isFetching}>
            {exporting ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
            Export CSV
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
