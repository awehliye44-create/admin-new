import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingRegisterDialog, EXPORT_RANGE_PRESETS } from '@/components/trips/BookingRegisterDialog';
import { TripLicensingDetails } from '@/components/trips/TripLicensingDetails';
import {
  deliverBookingRegisterFile,
  fetchBookingRegister,
  fetchBookingRegisterOptions,
  fetchTripLicensingDetails,
  recordBookingRegisterExport,
  type BookingRegisterRow,
} from '@/lib/tripLicensingRegister';

vi.mock('@/lib/tripLicensingRegister', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tripLicensingRegister')>();
  return {
    ...actual,
    deliverBookingRegisterFile: vi.fn(),
    fetchBookingRegister: vi.fn(),
    fetchBookingRegisterOptions: vi.fn(),
    fetchTripLicensingDetails: vi.fn(),
    recordBookingRegisterExport: vi.fn(),
  };
});

const registerRow: BookingRegisterRow = {
  trip_id: 'trip-1',
  booking_reference: 'MK001',
  record_date: '2026-12-16T12:00:00.000Z',
  booking_created_at: '2026-12-16T11:50:00.000Z',
  booking_source: 'admin',
  hirer_name: 'A Passenger',
  hirer_type: 'Passenger',
  passenger_name: 'A Passenger',
  passenger_phone: '07123456789',
  agreed_pickup_time: '2026-12-16T11:50:00.000Z',
  pickup_time_basis: 'Immediate (time of booking)',
  pickup_address: 'Pickup',
  destination_address: 'Destination',
  driver_name: 'A Driver',
  driver_code: 'MK007',
  vehicle_registration: 'KX23 EHE',
  licensing_council: 'Milton Keynes Council',
  council_verification: 'Not verified',
  assigned_at: '2026-12-16T11:51:00.000Z',
  accepted_at: '2026-12-16T11:51:00.000Z',
  arrived_at: null,
  started_at: null,
  completed_at: null,
  quoted_fare_pence: 850,
  final_fare_pence: null,
  currency: 'GBP',
  status: 'cancelled',
  financial_outcome: null,
  cancelled_at: '2026-12-16T12:00:00.000Z',
  cancelled_by: 'passenger',
  cancellation_reason: 'Changed plans',
  service_area: 'Milton Keynes',
  dispatch_status: 'cancelled',
  dispatch_mode: 'auto',
};

function renderWithQuery(node: React.ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>);
}

describe('booking licensing interface', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(fetchTripLicensingDetails).mockResolvedValue({
      trip_id: 'trip-1',
      vehicle_registration: 'KX23 EHE',
      licensing_council: 'Milton Keynes Council',
      council_verification: 'Not verified',
    });
    vi.mocked(fetchBookingRegisterOptions).mockResolvedValue({
      councils: ['Milton Keynes Council'],
      serviceAreas: [{ id: 'area-1', name: 'Milton Keynes' }],
      statuses: ['cancelled', 'completed'],
    });
    vi.mocked(fetchBookingRegister).mockResolvedValue([registerRow]);
    vi.mocked(deliverBookingRegisterFile).mockResolvedValue('downloaded');
    vi.mocked(recordBookingRegisterExport).mockResolvedValue(undefined);
  });

  it('shows the preserved vehicle and council in Trip Details', async () => {
    renderWithQuery(<TripLicensingDetails tripId="trip-1" />);
    expect(await screen.findByText('KX23 EHE')).toBeInTheDocument();
    expect(screen.getByText('Milton Keynes Council')).toBeInTheDocument();
    expect(screen.getByText('Not verified')).toBeInTheDocument();
    expect(fetchTripLicensingDetails).toHaveBeenCalledWith('trip-1');
  });

  it('previews a cancelled booking, then exports and logs it as CSV and as PDF', async () => {
    renderWithQuery(<BookingRegisterDialog open onOpenChange={() => undefined} />);
    expect(await screen.findByText('MK001')).toBeInTheDocument();
    expect(screen.getByText('1 record found')).toBeInTheDocument();
    expect(screen.getByText('cancelled')).toBeInTheDocument();
    expect(screen.getByText('A Driver · MK007')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(deliverBookingRegisterFile).toHaveBeenCalledTimes(1));
    const [csvName, csvBlob] = vi.mocked(deliverBookingRegisterFile).mock.calls[0];
    expect(csvName).toMatch(/all-councils\.csv$/);
    expect(csvBlob.type).toContain('text/csv');
    await waitFor(() => expect(recordBookingRegisterExport).toHaveBeenCalledWith(expect.any(Object), 'csv'));

    await waitFor(() => expect(screen.getByRole('button', { name: 'Export PDF' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Export PDF' }));
    await waitFor(() => expect(deliverBookingRegisterFile).toHaveBeenCalledTimes(2), { timeout: 15_000 });
    const [pdfName, pdfBlob] = vi.mocked(deliverBookingRegisterFile).mock.calls[1];
    expect(pdfName).toMatch(/\.pdf$/);
    expect(pdfBlob.type).toBe('application/pdf');
    expect(recordBookingRegisterExport).toHaveBeenLastCalledWith(expect.any(Object), 'pdf');
  }, 30_000);

  it('retrieves with the chosen driver ID and defaults to the last 30 days', async () => {
    renderWithQuery(<BookingRegisterDialog open onOpenChange={() => undefined} />);
    await screen.findByText('MK001');
    const first = vi.mocked(fetchBookingRegister).mock.calls[0][0];
    const days = (new Date(first.end).getTime() - new Date(first.start).getTime()) / 86_400_000;
    expect(Math.round(days)).toBe(31);

    fireEvent.change(screen.getByLabelText('Driver ID'), { target: { value: 'MK007' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retrieve records' }));
    await waitFor(() => expect(vi.mocked(fetchBookingRegister).mock.calls.at(-1)?.[0].driverCode).toBe('MK007'));
  });

  it('offers every required period up to 24 months', () => {
    expect(EXPORT_RANGE_PRESETS.map((preset) => preset.label)).toEqual([
      'Last 7 days', 'Last 30 days', 'Last 3 months', 'Last 6 months', 'Last 12 months', 'Last 24 months',
    ]);
  });
});
