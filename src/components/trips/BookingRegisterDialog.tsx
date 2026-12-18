import { useEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { endOfDay, format, parseISO, startOfDay, subDays, subMonths } from 'date-fns';
import { AlertTriangle, Download, FileText, Loader2, Search } from 'lucide-react';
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
  buildBookingRegisterCsvBlob,
  buildBookingRegisterPdfBlob,
  deliverBookingRegisterFile,
  fetchBookingRegister,
  fetchBookingRegisterOptions,
  loadBookingRegisterPdfModules,
  recordBookingRegisterExport,
  type BookingRegisterExportFormat,
  type BookingRegisterFilters,
  type BookingRegisterPdfModules,
} from '@/lib/tripLicensingRegister';

const PREVIEW_LIMIT = 50;
const ALL = 'all';

/** Licensing records are kept for 24 months, so that is the longest preset. */
export const EXPORT_RANGE_PRESETS = [
  { value: '7d', label: 'Last 7 days', start: (now: Date) => subDays(now, 7) },
  { value: '30d', label: 'Last 30 days', start: (now: Date) => subDays(now, 30) },
  { value: '3m', label: 'Last 3 months', start: (now: Date) => subMonths(now, 3) },
  { value: '6m', label: 'Last 6 months', start: (now: Date) => subMonths(now, 6) },
  { value: '12m', label: 'Last 12 months', start: (now: Date) => subMonths(now, 12) },
  { value: '24m', label: 'Last 24 months', start: (now: Date) => subMonths(now, 24) },
] as const;
const CUSTOM_RANGE = 'custom';
const DEFAULT_PRESET = '30d';

type RangeChoice = typeof EXPORT_RANGE_PRESETS[number]['value'] | typeof CUSTOM_RANGE;

type FormState = {
  range: RangeChoice;
  start: string;
  end: string;
  driverCode: string;
  serviceAreaId: string;
  status: string;
  council: string;
};

function day(date: Date): string {
  return format(date, 'yyyy-MM-dd');
}

function presetDates(range: RangeChoice): { start: string; end: string } | null {
  const preset = EXPORT_RANGE_PRESETS.find((item) => item.value === range);
  if (!preset) return null;
  const now = new Date();
  return { start: day(preset.start(now)), end: day(now) };
}

function initialForm(): FormState {
  return {
    range: DEFAULT_PRESET,
    ...presetDates(DEFAULT_PRESET)!,
    driverCode: '',
    serviceAreaId: ALL,
    status: ALL,
    council: ALL,
  };
}

function displayDate(value: string | null): string {
  if (!value) return '—';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? '—' : format(parsed, 'dd MMM yyyy, HH:mm');
}

function readable(value: string): string {
  return value.replace(/_/g, ' ');
}

export function BookingRegisterDialog({ open, onOpenChange }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const [form, setForm] = useState<FormState>(initialForm);
  const [applied, setApplied] = useState<FormState>(initialForm);
  const [exporting, setExporting] = useState<BookingRegisterExportFormat | null>(null);
  const pdfModules = useRef<Promise<BookingRegisterPdfModules> | null>(null);

  const optionsQuery = useQuery({
    queryKey: ['booking-register-options'],
    queryFn: fetchBookingRegisterOptions,
    enabled: open,
    staleTime: 5 * 60_000,
  });

  const filters = useMemo<BookingRegisterFilters>(() => ({
    start: startOfDay(parseISO(applied.start)).toISOString(),
    end: endOfDay(parseISO(applied.end)).toISOString(),
    council: applied.council === ALL ? null : applied.council,
    driverCode: applied.driverCode.trim() || null,
    serviceAreaId: applied.serviceAreaId === ALL ? null : applied.serviceAreaId,
    status: applied.status === ALL ? null : applied.status,
  }), [applied]);

  const registerQuery = useQuery({
    queryKey: ['booking-register', filters],
    queryFn: () => fetchBookingRegister(filters),
    enabled: open,
    staleTime: 30_000,
  });

  // Load the PDF builder while the records load, so the export click can deliver the file at once.
  useEffect(() => {
    if (open && !pdfModules.current) pdfModules.current = loadBookingRegisterPdfModules();
  }, [open]);

  const rows = registerQuery.data ?? [];
  const previewRows = rows.slice(0, PREVIEW_LIMIT);
  const options = optionsQuery.data;

  const setRange = (range: RangeChoice) => {
    setForm((current) => ({ ...current, range, ...(presetDates(range) ?? {}) }));
  };

  const retrieve = () => {
    if (!form.start || !form.end || parseISO(form.start) > parseISO(form.end)) {
      toast.error('Choose a valid date range');
      return;
    }
    if (JSON.stringify(form) === JSON.stringify(applied)) {
      void registerQuery.refetch();
    } else {
      setApplied(form);
    }
  };

  const filterSummary = (): string[] => {
    const serviceArea = options?.serviceAreas.find((item) => item.id === applied.serviceAreaId)?.name;
    return [
      `Record dates ${format(parseISO(applied.start), 'dd MMM yyyy')} to ${format(parseISO(applied.end), 'dd MMM yyyy')}`
        + ` · Driver ID: ${applied.driverCode.trim() || 'all'}`
        + ` · Service area: ${serviceArea ?? 'all'}`
        + ` · Trip status: ${applied.status === ALL ? 'all' : readable(applied.status)}`
        + ` · Licensing council: ${applied.council === ALL ? 'all' : applied.council}`,
    ];
  };

  const exportRecords = async (fileFormat: BookingRegisterExportFormat) => {
    if (rows.length === 0) return;
    setExporting(fileFormat);
    try {
      const blob = fileFormat === 'csv'
        ? buildBookingRegisterCsvBlob(rows)
        : buildBookingRegisterPdfBlob(rows, { filters: filterSummary() }, await (pdfModules.current ??= loadBookingRegisterPdfModules()));
      // Start the log entry before handing over the file; it never depends on the download finishing.
      const logged = recordBookingRegisterExport(filters, fileFormat);
      logged.catch(() => undefined);
      const outcome = await deliverBookingRegisterFile(
        bookingRegisterFilename(applied.start, applied.end, filters.council, fileFormat),
        blob,
      );
      await logged;
      if (outcome !== 'cancelled') {
        toast.success(`${rows.length} booking record${rows.length === 1 ? '' : 's'} ${outcome === 'shared' ? 'shared' : 'exported'} as ${fileFormat.toUpperCase()}`);
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Record export failed');
    } finally {
      setExporting(null);
    }
  };

  const busy = exporting !== null || registerQuery.isFetching;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-6xl max-h-[90vh] overflow-y-auto grid-cols-[minmax(0,1fr)]">
        <DialogHeader>
          <DialogTitle>Export records</DialogTitle>
          <DialogDescription>
            Completed, cancelled, expired and no-show bookings as recorded at the time. Every export is logged.
          </DialogDescription>
        </DialogHeader>

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3 items-end">
          <div className="space-y-1.5">
            <Label>Date range</Label>
            <Select value={form.range} onValueChange={(value) => setRange(value as RangeChoice)}>
              <SelectTrigger aria-label="Date range">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {EXPORT_RANGE_PRESETS.map((preset) => (
                  <SelectItem key={preset.value} value={preset.value}>{preset.label}</SelectItem>
                ))}
                <SelectItem value={CUSTOM_RANGE}>Custom range</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="register-from">From date</Label>
            <Input
              id="register-from"
              type="date"
              value={form.start}
              max={form.end || undefined}
              onChange={(event) => setForm((current) => ({ ...current, range: CUSTOM_RANGE, start: event.target.value }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="register-to">To date</Label>
            <Input
              id="register-to"
              type="date"
              value={form.end}
              min={form.start || undefined}
              onChange={(event) => setForm((current) => ({ ...current, range: CUSTOM_RANGE, end: event.target.value }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label htmlFor="register-driver">Driver ID</Label>
            <Input
              id="register-driver"
              placeholder="All drivers"
              value={form.driverCode}
              onChange={(event) => setForm((current) => ({ ...current, driverCode: event.target.value }))}
            />
          </div>
          <div className="space-y-1.5">
            <Label>Service area</Label>
            <Select value={form.serviceAreaId} onValueChange={(value) => setForm((current) => ({ ...current, serviceAreaId: value }))}>
              <SelectTrigger aria-label="Service area filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All service areas</SelectItem>
                {(options?.serviceAreas ?? []).map((item) => <SelectItem key={item.id} value={item.id}>{item.name}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5">
            <Label>Trip status</Label>
            <Select value={form.status} onValueChange={(value) => setForm((current) => ({ ...current, status: value }))}>
              <SelectTrigger aria-label="Trip status filter" className="capitalize">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All statuses</SelectItem>
                {(options?.statuses ?? []).map((item) => (
                  <SelectItem key={item} value={item} className="capitalize">{readable(item)}</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div className="space-y-1.5 md:col-span-2">
            <Label>Licensing council</Label>
            <Select value={form.council} onValueChange={(value) => setForm((current) => ({ ...current, council: value }))}>
              <SelectTrigger aria-label="Licensing council filter">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value={ALL}>All councils</SelectItem>
                {(options?.councils ?? []).map((item) => <SelectItem key={item} value={item}>{item}</SelectItem>)}
              </SelectContent>
            </Select>
          </div>
          <Button onClick={retrieve} disabled={registerQuery.isFetching}>
            {registerQuery.isFetching ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Search className="h-4 w-4 mr-2" />}
            Retrieve records
          </Button>
        </div>

        {optionsQuery.isError ? (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Filter choices failed to load</AlertTitle>
            <AlertDescription>{optionsQuery.error.message}</AlertDescription>
          </Alert>
        ) : null}

        {registerQuery.isError ? (
          <Alert variant="destructive">
            <AlertTriangle className="h-4 w-4" />
            <AlertTitle>Booking records failed to load</AlertTitle>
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
              {rows.length > PREVIEW_LIMIT ? <span>Previewing the first {PREVIEW_LIMIT}; the export includes all {rows.length}.</span> : null}
            </div>
            <div className="rounded-md border overflow-x-auto">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Trip ID</TableHead>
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
                      <TableCell>{[row.driver_name, row.driver_code].filter(Boolean).join(' · ') || 'Not recorded'}</TableCell>
                      <TableCell className="font-medium">{row.vehicle_registration || 'Not recorded'}</TableCell>
                      <TableCell>{row.licensing_council || 'Not recorded'}</TableCell>
                      <TableCell><Badge variant={row.council_verification === 'Verified' ? 'secondary' : 'outline'}>{row.council_verification}</Badge></TableCell>
                      <TableCell className="capitalize">{row.status ? readable(row.status) : 'Not recorded'}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          </div>
        )}

        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Close</Button>
          <Button variant="outline" onClick={() => void exportRecords('pdf')} disabled={rows.length === 0 || busy}>
            {exporting === 'pdf' ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <FileText className="h-4 w-4 mr-2" />}
            Export PDF
          </Button>
          <Button onClick={() => void exportRecords('csv')} disabled={rows.length === 0 || busy}>
            {exporting === 'csv' ? <Loader2 className="h-4 w-4 mr-2 animate-spin" /> : <Download className="h-4 w-4 mr-2" />}
            Export CSV
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
