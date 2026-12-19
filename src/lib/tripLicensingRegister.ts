import { supabase } from '@/integrations/supabase/client';
import type { ExportCell } from '@/lib/financeExport';

export type CouncilVerification = 'Verified' | 'Not verified';

export type TripLicensingDetails = {
  trip_id: string;
  vehicle_registration: string | null;
  licensing_council: string | null;
  council_verification: CouncilVerification;
};

/** One historical booking exactly as stored; a null means the detail was never recorded. */
export type BookingRegisterRow = {
  trip_id: string;
  booking_reference: string;
  record_date: string | null;
  booking_created_at: string | null;
  booking_source: string | null;
  hirer_name: string | null;
  hirer_type: string | null;
  passenger_name: string | null;
  passenger_phone: string | null;
  agreed_pickup_time: string | null;
  pickup_time_basis: string | null;
  pickup_address: string | null;
  destination_address: string | null;
  driver_name: string | null;
  driver_code: string | null;
  vehicle_registration: string | null;
  licensing_council: string | null;
  council_verification: CouncilVerification;
  assigned_at: string | null;
  accepted_at: string | null;
  arrived_at: string | null;
  started_at: string | null;
  completed_at: string | null;
  quoted_fare_pence: number | null;
  final_fare_pence: number | null;
  currency: string | null;
  status: string | null;
  financial_outcome: string | null;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancellation_reason: string | null;
  service_area: string | null;
  dispatch_status: string | null;
  dispatch_mode: string | null;
};

export type BookingRegisterFilters = {
  start: string;
  end: string;
  council?: string | null;
  driverCode?: string | null;
  serviceAreaId?: string | null;
  status?: string | null;
};

export type BookingRegisterOptions = {
  councils: string[];
  serviceAreas: Array<{ id: string; name: string }>;
  statuses: string[];
};

export type BookingRegisterExportFormat = 'csv' | 'pdf';

export const NOT_RECORDED = 'Not recorded';
export const NOT_APPLICABLE = 'Not applicable';

const CANCELLED_STATUSES = new Set([
  'cancelled', 'canceled', 'customer_cancelled', 'driver_cancelled', 'no_show', 'expired', 'rejected', 'failed',
]);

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

function filterBody(filters: BookingRegisterFilters): Record<string, unknown> {
  return {
    start: filters.start,
    end: filters.end,
    council: filters.council || null,
    driver_code: filters.driverCode?.trim() || null,
    service_area_id: filters.serviceAreaId || null,
    status: filters.status || null,
  };
}

export async function fetchTripLicensingDetails(tripId: string): Promise<TripLicensingDetails> {
  return invokeBookingRegister<TripLicensingDetails>({ action: 'details', trip_id: tripId });
}

export async function fetchBookingRegisterOptions(): Promise<BookingRegisterOptions> {
  const payload = await invokeBookingRegister<{
    councils?: unknown;
    service_areas?: unknown;
    statuses?: unknown;
  }>({ action: 'options' });
  const strings = (value: unknown) => (Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []);
  return {
    councils: strings(payload.councils),
    statuses: strings(payload.statuses),
    serviceAreas: Array.isArray(payload.service_areas)
      ? payload.service_areas.filter((item): item is { id: string; name: string } => (
        !!item && typeof (item as { id?: unknown }).id === 'string' && typeof (item as { name?: unknown }).name === 'string'
      ))
      : [],
  };
}

/** Loads every matching record, page by page, so exports are never limited to what is on screen. */
export async function fetchBookingRegister(filters: BookingRegisterFilters): Promise<BookingRegisterRow[]> {
  const byId = new Map<string, BookingRegisterRow>();
  let offset = 0;
  for (;;) {
    const payload = await invokeBookingRegister<{ rows?: unknown; count?: number }>({
      action: 'export',
      ...filterBody(filters),
      offset,
    });
    const page = Array.isArray(payload.rows) ? payload.rows as BookingRegisterRow[] : [];
    page.forEach((row) => byId.set(row.trip_id, row));
    offset += page.length;
    if (page.length === 0 || offset >= (payload.count ?? 0)) break;
  }
  return [...byId.values()];
}

/** Records the file an administrator produced, in the export log. */
export async function recordBookingRegisterExport(
  filters: BookingRegisterFilters,
  format: BookingRegisterExportFormat,
): Promise<void> {
  await invokeBookingRegister<{ count?: number }>({ action: 'record_export', ...filterBody(filters), format });
}

function exportTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
}

function dateTimeCell(value: string | null, missing = NOT_RECORDED): string {
  if (!value) return missing;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return missing;
  const pad = (part: number) => String(part).padStart(2, '0');
  return `${pad(parsed.getDate())}/${pad(parsed.getMonth() + 1)}/${parsed.getFullYear()} ${pad(parsed.getHours())}:${pad(parsed.getMinutes())}`;
}

function textCell(value: string | null | undefined, missing = NOT_RECORDED): string {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || missing;
}

function fareCell(pence: number | null, currency: string | null, missing = NOT_RECORDED): string {
  if (typeof pence !== 'number' || !Number.isFinite(pence)) return missing;
  return `${(pence / 100).toFixed(2)}${currency ? ` ${currency}` : ''}`;
}

function readable(value: string | null): string | null {
  return value ? value.replace(/_/g, ' ') : null;
}

/**
 * The export columns, in order. Values come only from what the booking stored at the time:
 * nothing is filled in from current driver, vehicle or customer profiles.
 */
export function buildBookingRegisterExportRows(
  rows: BookingRegisterRow[],
): Array<Record<string, ExportCell>> {
  const timeZone = exportTimeZone();
  return rows.map((row) => {
    const completed = row.status === 'completed';
    const cancelled = !!row.cancelled_at || CANCELLED_STATUSES.has(row.status ?? '');
    const notReached = completed ? NOT_RECORDED : NOT_APPLICABLE;
    const cancellationMissing = cancelled ? NOT_RECORDED : NOT_APPLICABLE;
    return {
      'Trip ID': row.booking_reference,
      'Booking date and time': dateTimeCell(row.booking_created_at),
      'Booking source': textCell(readable(row.booking_source)),
      Hirer: textCell(row.hirer_name),
      'Hirer type': textCell(row.hirer_type),
      'Passenger name': textCell(row.passenger_name),
      'Passenger phone': textCell(row.passenger_phone),
      'Agreed pickup time': dateTimeCell(row.agreed_pickup_time),
      'Pickup time type': textCell(row.pickup_time_basis),
      'Pickup address': textCell(row.pickup_address),
      'Destination address': textCell(row.destination_address),
      'Driver name': textCell(row.driver_name),
      'Driver ID': textCell(row.driver_code),
      'Vehicle registration': textCell(row.vehicle_registration),
      'Licensing council': textCell(row.licensing_council),
      'Council verification': row.council_verification,
      'Assigned at': dateTimeCell(row.assigned_at),
      'Accepted at': dateTimeCell(row.accepted_at),
      'Arrived at pickup': dateTimeCell(row.arrived_at),
      'Trip started': dateTimeCell(row.started_at, notReached),
      'Trip completed': dateTimeCell(row.completed_at, notReached),
      'Quoted fare': fareCell(row.quoted_fare_pence, row.currency),
      'Final fare': fareCell(row.final_fare_pence, row.currency, notReached),
      'Trip status': textCell(readable(row.status)),
      'Cancelled at': dateTimeCell(row.cancelled_at, cancellationMissing),
      'Cancelled by': textCell(readable(row.cancelled_by), cancellationMissing),
      'Cancellation reason': textCell(row.cancellation_reason, cancellationMissing),
      'Service area': textCell(row.service_area),
      'Time zone of times shown': timeZone,
    };
  });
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

export function buildBookingRegisterCsvBlob(rows: BookingRegisterRow[]): Blob {
  // The BOM makes Excel read accented names and addresses correctly.
  return new Blob([`\uFEFF${buildBookingRegisterCsv(rows)}`], { type: 'text/csv;charset=utf-8' });
}

export type BookingRegisterPdfModules = {
  jsPDF: typeof import('jspdf').jsPDF;
  autoTable: typeof import('jspdf-autotable').autoTable;
};

export async function loadBookingRegisterPdfModules(): Promise<BookingRegisterPdfModules> {
  const [{ jsPDF }, { autoTable }] = await Promise.all([import('jspdf'), import('jspdf-autotable')]);
  return { jsPDF, autoTable };
}

export type BookingRegisterExportSummary = {
  /** Plain-language description of the filters used, printed at the top of the PDF. */
  filters: string[];
  exportedBy?: string | null;
};

const PDF_PAIRS_PER_ROW = 3;

/** A record-by-record PDF: every booking is a labelled block, so no column is cut off. */
export function buildBookingRegisterPdfBlob(
  rows: BookingRegisterRow[],
  summary: BookingRegisterExportSummary,
  modules: BookingRegisterPdfModules,
): Blob {
  const doc = new modules.jsPDF({ orientation: 'landscape', unit: 'pt', format: 'a4', compress: true });
  const margin = 32;
  const pageWidth = doc.internal.pageSize.getWidth();

  doc.setFont('helvetica', 'bold');
  doc.setFontSize(14);
  doc.text('ONECAB booking records', margin, margin + 6);
  doc.setFont('helvetica', 'normal');
  doc.setFontSize(9);
  const headerLines = [
    `${rows.length} record${rows.length === 1 ? '' : 's'} · exported ${dateTimeCell(new Date().toISOString())} (${exportTimeZone()})${summary.exportedBy ? ` by ${summary.exportedBy}` : ''}`,
    ...summary.filters,
    `"${NOT_RECORDED}" marks a detail that was not stored at the time of the booking; nothing has been filled in from current profiles.`,
  ];
  const wrapped = headerLines.flatMap((line) => doc.splitTextToSize(line, pageWidth - margin * 2) as string[]);
  doc.text(wrapped, margin, margin + 22);

  const body: unknown[][] = [];
  buildBookingRegisterExportRows(rows).forEach((record) => {
    const entries = Object.entries(record).filter(([label]) => label !== 'Trip ID' && label !== 'Time zone of times shown');
    body.push([{
      content: `${record['Trip ID']}  ·  ${record['Trip status']}`,
      colSpan: PDF_PAIRS_PER_ROW * 2,
      styles: { fontStyle: 'bold', fillColor: [255, 208, 0], textColor: [15, 15, 15] },
    }]);
    for (let index = 0; index < entries.length; index += PDF_PAIRS_PER_ROW) {
      const cells: unknown[] = [];
      for (let pair = 0; pair < PDF_PAIRS_PER_ROW; pair += 1) {
        const entry = entries[index + pair];
        cells.push(
          { content: entry ? entry[0] : '', styles: { fontStyle: 'bold', textColor: [90, 90, 90] } },
          entry ? String(entry[1] ?? NOT_RECORDED) : '',
        );
      }
      body.push(cells);
    }
  });

  const labelWidth = 92;
  const valueWidth = (pageWidth - margin * 2 - labelWidth * PDF_PAIRS_PER_ROW) / PDF_PAIRS_PER_ROW;
  modules.autoTable(doc, {
    startY: margin + 22 + wrapped.length * 11 + 6,
    margin: { left: margin, right: margin, top: margin, bottom: margin + 10 },
    body: body as never,
    theme: 'grid',
    styles: { font: 'helvetica', fontSize: 7.5, cellPadding: 3, overflow: 'linebreak', valign: 'top' },
    columnStyles: Object.fromEntries(
      Array.from({ length: PDF_PAIRS_PER_ROW * 2 }, (_, column) => [column, { cellWidth: column % 2 === 0 ? labelWidth : valueWidth }]),
    ),
    rowPageBreak: 'avoid',
    didDrawPage: () => {
      doc.setFontSize(8);
      doc.setTextColor(110);
      doc.text(
        `ONECAB booking records · page ${doc.getNumberOfPages()}`,
        margin,
        doc.internal.pageSize.getHeight() - 16,
      );
      doc.setTextColor(0);
    },
  });

  return doc.output('blob');
}

export function bookingRegisterFilename(
  start: string,
  end: string,
  council: string | null | undefined,
  format: BookingRegisterExportFormat,
): string {
  const councilPart = council
    ? `-${council.toLowerCase().replace(/council$/i, '').trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`
    : '-all-councils';
  return `onecab-booking-records-${start}-to-${end}${councilPart}.${format}`;
}

/** The file is already built; this runs directly from the export click for iOS Safari. */
export async function deliverBookingRegisterFile(
  filename: string,
  blob: Blob,
): Promise<'shared' | 'downloaded' | 'cancelled'> {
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
