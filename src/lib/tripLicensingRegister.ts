import { supabase } from '@/integrations/supabase/client';
import type { ExportCell } from '@/lib/financeExport';

export type CouncilVerification = 'Verified' | 'Not verified';

export type TripLicensingDetails = {
  trip_id: string;
  vehicle_registration: string | null;
  licensing_council: string | null;
  council_verification: CouncilVerification;
};

export type BookingRegisterRow = {
  trip_id: string;
  booking_reference: string;
  record_date: string | null;
  booking_created_at: string | null;
  accepted_at: string | null;
  completed_at: string | null;
  cancelled_at: string | null;
  status: string | null;
  financial_outcome: string | null;
  passenger_name: string | null;
  passenger_phone: string | null;
  pickup_address: string | null;
  destination_address: string | null;
  driver_code: string | null;
  driver_name: string | null;
  vehicle_registration: string | null;
  licensing_council: string | null;
  council_verification: CouncilVerification;
  service_area: string | null;
  dispatch_status: string | null;
  dispatch_mode: string | null;
};

type RpcPayload = {
  ok?: boolean;
  code?: string;
  error?: string;
};

async function invokeBookingRegister<T>(body: Record<string, unknown>): Promise<T> {
  const { data, error } = await supabase.functions.invoke('admin-booking-register', { body });
  if (error) throw new Error(error.message || 'Could not retrieve booking records');
  const payload = (data ?? {}) as RpcPayload;
  if (payload.ok !== true) {
    throw new Error(payload.error || 'Could not retrieve booking records');
  }
  return data as T;
}

export async function fetchTripLicensingDetails(tripId: string): Promise<TripLicensingDetails> {
  return invokeBookingRegister<TripLicensingDetails>({ action: 'details', trip_id: tripId });
}

export async function fetchBookingRegisterCouncils(): Promise<string[]> {
  const payload = await invokeBookingRegister<{ councils?: unknown }>({ action: 'options' });
  return Array.isArray(payload.councils)
    ? payload.councils.filter((value): value is string => typeof value === 'string')
    : [];
}

export async function fetchBookingRegister(args: {
  start: string;
  end: string;
  council?: string | null;
}): Promise<BookingRegisterRow[]> {
  const payload = await invokeBookingRegister<{ rows?: unknown }>({
    action: 'export',
    start: args.start,
    end: args.end,
    council: args.council || null,
  });
  return Array.isArray(payload.rows) ? payload.rows as BookingRegisterRow[] : [];
}

export function buildBookingRegisterExportRows(
  rows: BookingRegisterRow[],
): Array<Record<string, ExportCell>> {
  return rows.map((row) => ({
    'Booking reference': row.booking_reference,
    'Record date': row.record_date,
    'Booking created at': row.booking_created_at,
    'Accepted at': row.accepted_at,
    'Completed at': row.completed_at,
    'Cancelled at': row.cancelled_at,
    Status: row.status,
    'Financial outcome': row.financial_outcome,
    'Passenger name': row.passenger_name,
    'Passenger phone': row.passenger_phone,
    Pickup: row.pickup_address,
    Destination: row.destination_address,
    'Driver code': row.driver_code,
    'Driver name': row.driver_name,
    'Vehicle registration': row.vehicle_registration,
    'Licensing council': row.licensing_council,
    'Council verification': row.council_verification,
    'Service area': row.service_area,
    'Dispatch status': row.dispatch_status,
    'Dispatch mode': row.dispatch_mode,
  }));
}

function escapeCsv(value: ExportCell): string {
  let text = String(value ?? '');
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return `"${text.replace(/"/g, '""')}"`;
}

export function buildBookingRegisterCsv(rows: BookingRegisterRow[]): string {
  const exportRows = buildBookingRegisterExportRows(rows);
  if (exportRows.length === 0) return '';
  const headers = Object.keys(exportRows[0]);
  return [
    headers.join(','),
    ...exportRows.map((row) => headers.map((header) => escapeCsv(row[header])).join(',')),
  ].join('\n');
}

export function bookingRegisterFilename(start: string, end: string, council?: string | null): string {
  const councilPart = council
    ? `-${council.toLowerCase().replace(/council$/i, '').trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
    : '-all-councils';
  return `onecab-booking-register-${start}-to-${end}${councilPart}.csv`;
}

/** Data is already loaded; this runs directly from the export click for iOS Safari. */
export async function deliverBookingRegisterCsv(
  filename: string,
  rows: BookingRegisterRow[],
): Promise<'shared' | 'downloaded' | 'cancelled'> {
  const blob = new Blob([buildBookingRegisterCsv(rows)], { type: 'text/csv;charset=utf-8' });
  const file = new File([blob], filename, { type: blob.type });
  const touch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
  if (touch && navigator.canShare?.({ files: [file] })) {
    try {
      await navigator.share({ files: [file], title: filename });
      return 'shared';
    } catch (error) {
      if ((error as DOMException).name === 'AbortError') return 'cancelled';
    }
  }

  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return 'downloaded';
}
