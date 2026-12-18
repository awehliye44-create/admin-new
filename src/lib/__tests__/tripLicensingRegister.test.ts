import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bookingRegisterFilename,
  buildBookingRegisterCsv,
  buildBookingRegisterExportRows,
  buildBookingRegisterPdfBlob,
  deliverBookingRegisterFile,
  fetchBookingRegister,
  loadBookingRegisterPdfModules,
  recordBookingRegisterExport,
  NOT_APPLICABLE,
  NOT_RECORDED,
  type BookingRegisterRow,
} from '@/lib/tripLicensingRegister';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@/integrations/supabase/client', () => ({
  supabase: { functions: { invoke } },
}));

function row(overrides: Partial<BookingRegisterRow> = {}): BookingRegisterRow {
  return {
    trip_id: 'trip-1',
    booking_reference: 'MK001',
    record_date: '2026-12-16T12:00:00.000Z',
    booking_created_at: '2026-12-16T11:50:00.000Z',
    booking_source: 'choose_ride',
    hirer_name: 'A Passenger',
    hirer_type: 'Passenger',
    passenger_name: 'A Passenger',
    passenger_phone: '07123456789',
    agreed_pickup_time: '2026-12-16T11:50:00.000Z',
    pickup_time_basis: 'Immediate (time of booking)',
    pickup_address: 'Pickup',
    destination_address: 'Destination',
    driver_name: 'A Driver',
    driver_code: 'MK001',
    vehicle_registration: 'KX23 EHE',
    licensing_council: 'Milton Keynes Council',
    council_verification: 'Verified',
    assigned_at: '2026-12-16T11:51:00.000Z',
    accepted_at: '2026-12-16T11:51:00.000Z',
    arrived_at: '2026-12-16T11:55:00.000Z',
    started_at: '2026-12-16T11:56:00.000Z',
    completed_at: '2026-12-16T12:00:00.000Z',
    quoted_fare_pence: 850,
    final_fare_pence: 900,
    currency: 'GBP',
    status: 'completed',
    financial_outcome: 'COMPLETED',
    cancelled_at: null,
    cancelled_by: null,
    cancellation_reason: null,
    service_area: 'Milton Keynes',
    dispatch_status: 'assigned',
    dispatch_mode: 'auto',
    ...overrides,
  };
}

const REQUIRED_COLUMNS = [
  'Trip ID', 'Booking date and time', 'Booking source', 'Hirer', 'Passenger name', 'Passenger phone',
  'Agreed pickup time', 'Pickup address', 'Destination address', 'Driver name', 'Driver ID',
  'Vehicle registration', 'Licensing council', 'Council verification', 'Assigned at', 'Accepted at',
  'Arrived at pickup', 'Trip started', 'Trip completed', 'Quoted fare', 'Final fare', 'Trip status',
  'Cancelled at', 'Cancelled by', 'Cancellation reason',
];

describe('trip history record export', () => {
  beforeEach(() => invoke.mockReset());

  it('includes every required booking detail as a column', () => {
    const [exported] = buildBookingRegisterExportRows([row()]);
    REQUIRED_COLUMNS.forEach((column) => expect(exported).toHaveProperty(column));
    expect(exported['Trip ID']).toBe('MK001');
    expect(exported['Driver ID']).toBe('MK001');
    expect(exported['Vehicle registration']).toBe('KX23 EHE');
    expect(exported['Licensing council']).toBe('Milton Keynes Council');
    expect(exported['Council verification']).toBe('Verified');
    expect(exported['Quoted fare']).toBe('8.50 GBP');
    expect(exported['Final fare']).toBe('9.00 GBP');
    expect(exported['Booking source']).toBe('choose ride');
  });

  it('marks unavailable history as Not recorded and never substitutes a value', () => {
    const [exported] = buildBookingRegisterExportRows([row({
      driver_name: null,
      vehicle_registration: null,
      licensing_council: null,
      council_verification: 'Not verified',
      passenger_phone: null,
      assigned_at: null,
      quoted_fare_pence: null,
    })]);
    expect(exported['Driver name']).toBe(NOT_RECORDED);
    expect(exported['Vehicle registration']).toBe(NOT_RECORDED);
    expect(exported['Licensing council']).toBe(NOT_RECORDED);
    expect(exported['Council verification']).toBe('Not verified');
    expect(exported['Passenger phone']).toBe(NOT_RECORDED);
    expect(exported['Assigned at']).toBe(NOT_RECORDED);
    expect(exported['Quoted fare']).toBe(NOT_RECORDED);
    expect(exported['Cancelled at']).toBe(NOT_APPLICABLE);
  });

  it('exports cancelled bookings with their cancellation details', () => {
    const [exported] = buildBookingRegisterExportRows([row({
      status: 'cancelled',
      started_at: null,
      completed_at: null,
      final_fare_pence: null,
      cancelled_at: '2026-12-16T12:00:00.000Z',
      cancelled_by: 'passenger',
      cancellation_reason: 'Changed plans',
    })]);
    expect(exported['Trip status']).toBe('cancelled');
    expect(exported['Cancelled at']).not.toBe(NOT_APPLICABLE);
    expect(exported['Cancelled by']).toBe('passenger');
    expect(exported['Cancellation reason']).toBe('Changed plans');
    expect(exported['Trip completed']).toBe(NOT_APPLICABLE);
    expect(exported['Final fare']).toBe(NOT_APPLICABLE);
  });

  it('contains no payment credentials, invoice links or email addresses', () => {
    const csv = buildBookingRegisterCsv([row()]);
    expect(csv.split('\n')[0]).not.toMatch(/provider|payment|invoice|token|email|card|url/i);
  });

  it('neutralises spreadsheet formulas in customer-provided text', () => {
    const csv = buildBookingRegisterCsv([row({ passenger_name: '=HYPERLINK("https://invalid.example")' })]);
    expect(csv).toContain('Passenger name');
    expect(csv).toContain(`"'=HYPERLINK(""https://invalid.example"")"`);
  });

  it('names the file by format, date range and council', () => {
    expect(bookingRegisterFilename('2026-01-01', '2026-12-31', 'Milton Keynes Council', 'csv'))
      .toBe('onecab-booking-records-2026-01-01-to-2026-12-31-milton-keynes.csv');
    expect(bookingRegisterFilename('2026-01-01', '2026-12-31', null, 'pdf'))
      .toBe('onecab-booking-records-2026-01-01-to-2026-12-31-all-councils.pdf');
  });

  it('loads every matching record beyond the first page and passes all filters', async () => {
    const pageOne = Array.from({ length: 1000 }, (_, index) => row({ trip_id: `trip-${index}` }));
    const pageTwo = Array.from({ length: 250 }, (_, index) => row({ trip_id: `trip-${1000 + index}` }));
    invoke
      .mockResolvedValueOnce({ data: { ok: true, count: 1250, rows: pageOne }, error: null })
      .mockResolvedValueOnce({ data: { ok: true, count: 1250, rows: pageTwo }, error: null });

    const rows = await fetchBookingRegister({
      start: '2026-01-01T00:00:00.000Z',
      end: '2026-12-31T23:59:59.999Z',
      council: 'Milton Keynes Council',
      driverCode: ' MK001 ',
      serviceAreaId: 'area-1',
      status: 'completed',
    });

    expect(rows).toHaveLength(1250);
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke.mock.calls[0][1].body).toMatchObject({
      action: 'export',
      offset: 0,
      council: 'Milton Keynes Council',
      driver_code: 'MK001',
      service_area_id: 'area-1',
      status: 'completed',
    });
    expect(invoke.mock.calls[1][1].body.offset).toBe(1000);
  });

  it('surfaces a refused export instead of returning an empty list', async () => {
    invoke.mockResolvedValueOnce({ data: { ok: false, code: 'FORBIDDEN', error: 'Not authorised' }, error: null });
    await expect(fetchBookingRegister({ start: 'a', end: 'b' })).rejects.toThrow('Not authorised');
  });

  it('logs the produced file with its format and filters', async () => {
    invoke.mockResolvedValueOnce({ data: { ok: true, count: 3 }, error: null });
    await recordBookingRegisterExport({ start: 's', end: 'e', status: 'no_show' }, 'pdf');
    expect(invoke.mock.calls[0][1].body).toMatchObject({ action: 'record_export', format: 'pdf', status: 'no_show' });
  });

  it('builds a real PDF holding every record', async () => {
    const modules = await loadBookingRegisterPdfModules();
    const rows = Array.from({ length: 300 }, (_, index) => row({ trip_id: `trip-${index}`, booking_reference: `MK-${index}` }));
    let printed = '';
    const started = performance.now();
    const blob = buildBookingRegisterPdfBlob(rows, { filters: ['Record dates 01 Jan 2026 to 31 Dec 2026'] }, {
      jsPDF: modules.jsPDF,
      autoTable: (doc, options) => {
        printed = JSON.stringify(options.body);
        modules.autoTable(doc, options);
      },
    });
    const elapsed = performance.now() - started;
    const bytes = new Uint8Array(await blob.arrayBuffer());
    expect(blob.type).toBe('application/pdf');
    expect(new TextDecoder('latin1').decode(bytes.slice(0, 5))).toBe('%PDF-');
    rows.forEach((item) => expect(printed).toContain(`${item.booking_reference}  ·  completed`));
    expect(printed).toContain('KX23 EHE');
    expect(bytes.length).toBeLessThan(1_500_000);
    expect(elapsed).toBeLessThan(20_000);
  }, 30_000);
});

describe('trip history record file delivery', () => {
  const originalCreate = URL.createObjectURL;
  const originalRevoke = URL.revokeObjectURL;

  beforeEach(() => {
    URL.createObjectURL = vi.fn(() => 'blob:records');
    URL.revokeObjectURL = vi.fn();
  });

  afterEach(() => {
    URL.createObjectURL = originalCreate;
    URL.revokeObjectURL = originalRevoke;
    vi.restoreAllMocks();
  });

  it('downloads the built file under its file name', async () => {
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    const outcome = await deliverBookingRegisterFile('records.csv', new Blob(['a'], { type: 'text/csv' }));
    expect(outcome).toBe('downloaded');
    expect(click).toHaveBeenCalledTimes(1);
  });
});
