import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  bookingRegisterFilename,
  buildBookingRegisterCsv,
  buildBookingRegisterExportRows,
  deliverBookingRegisterCsv,
  type BookingRegisterRow,
} from '@/lib/tripLicensingRegister';

function row(overrides: Partial<BookingRegisterRow> = {}): BookingRegisterRow {
  return {
    trip_id: 'trip-1',
    booking_reference: 'MK001',
    record_date: '2026-12-16T12:00:00.000Z',
    booking_created_at: '2026-12-16T11:50:00.000Z',
    accepted_at: '2026-12-16T11:51:00.000Z',
    completed_at: '2026-12-16T12:00:00.000Z',
    cancelled_at: null,
    status: 'completed',
    financial_outcome: 'COMPLETED',
    passenger_name: 'A Passenger',
    passenger_phone: '07123456789',
    pickup_address: 'Pickup',
    destination_address: 'Destination',
    driver_code: 'MK001',
    driver_name: 'A Driver',
    vehicle_registration: 'KX23 EHE',
    licensing_council: 'Milton Keynes Council',
    council_verification: 'Verified',
    service_area: 'Milton Keynes',
    dispatch_status: 'assigned',
    dispatch_mode: 'auto',
    ...overrides,
  };
}

describe('booking register export', () => {
  it('includes the preserved registration, driver council and verification status', () => {
    const [exported] = buildBookingRegisterExportRows([row()]);
    expect(exported['Vehicle registration']).toBe('KX23 EHE');
    expect(exported['Licensing council']).toBe('Milton Keynes Council');
    expect(exported['Council verification']).toBe('Verified');
  });

  it('keeps cancelled and unfulfilled records exportable with Not verified intact', () => {
    const [exported] = buildBookingRegisterExportRows([row({
      status: 'cancelled',
      completed_at: null,
      cancelled_at: '2026-12-16T12:00:00.000Z',
      licensing_council: null,
      council_verification: 'Not verified',
    })]);
    expect(exported.Status).toBe('cancelled');
    expect(exported['Cancelled at']).toBe('2026-12-16T12:00:00.000Z');
    expect(exported['Council verification']).toBe('Not verified');
  });

  it('neutralises spreadsheet formulas in customer-provided text', () => {
    const csv = buildBookingRegisterCsv([row({ passenger_name: '=HYPERLINK("https://invalid.example")' })]);
    expect(csv).toContain('Passenger name');
    expect(csv).toContain('"\'=HYPERLINK(""https://invalid.example"")"');
  });

  it('names the file by date and council', () => {
    expect(bookingRegisterFilename('2025-12-16', '2026-12-16', 'Milton Keynes Council'))
      .toBe('onecab-booking-register-2025-12-16-to-2026-12-16-milton-keynes.csv');
  });

  describe('browser delivery', () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
    });

    it('downloads a non-empty CSV blob and releases its object URL later', async () => {
      const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
      const createObjectURL = vi.fn((_blob: Blob) => 'blob:booking-register');
      const revokeObjectURL = vi.fn();
      vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));

      await expect(deliverBookingRegisterCsv('register.csv', [row()])).resolves.toBe('downloaded');
      expect(createObjectURL).toHaveBeenCalledOnce();
      const blob = createObjectURL.mock.calls[0][0];
      expect(blob.size).toBeGreaterThan(0);
      expect(blob.type).toBe('text/csv;charset=utf-8');
      expect(click).toHaveBeenCalledOnce();
      expect(revokeObjectURL).not.toHaveBeenCalled();
      vi.runAllTimers();
      expect(revokeObjectURL).toHaveBeenCalledWith('blob:booking-register');
    });
  });
});
