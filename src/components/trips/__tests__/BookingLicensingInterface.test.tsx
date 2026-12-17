import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BookingRegisterDialog } from '@/components/trips/BookingRegisterDialog';
import { TripLicensingDetails } from '@/components/trips/TripLicensingDetails';
import {
  deliverBookingRegisterCsv,
  fetchBookingRegister,
  fetchBookingRegisterCouncils,
  fetchTripLicensingDetails,
  type BookingRegisterRow,
} from '@/lib/tripLicensingRegister';

vi.mock('@/lib/tripLicensingRegister', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/tripLicensingRegister')>();
  return {
    ...actual,
    deliverBookingRegisterCsv: vi.fn(),
    fetchBookingRegister: vi.fn(),
    fetchBookingRegisterCouncils: vi.fn(),
    fetchTripLicensingDetails: vi.fn(),
  };
});

const registerRow: BookingRegisterRow = {
  trip_id: 'trip-1',
  booking_reference: 'MK001',
  record_date: '2026-12-16T12:00:00.000Z',
  booking_created_at: '2026-12-16T11:50:00.000Z',
  accepted_at: '2026-12-16T11:51:00.000Z',
  completed_at: null,
  cancelled_at: '2026-12-16T12:00:00.000Z',
  status: 'cancelled',
  financial_outcome: null,
  passenger_name: 'A Passenger',
  passenger_phone: '07123456789',
  pickup_address: 'Pickup',
  destination_address: 'Destination',
  driver_code: 'MK001',
  driver_name: 'A Driver',
  vehicle_registration: 'KX23 EHE',
  licensing_council: 'Milton Keynes Council',
  council_verification: 'Not verified',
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
    vi.mocked(fetchBookingRegisterCouncils).mockResolvedValue(['Milton Keynes Council']);
    vi.mocked(fetchBookingRegister).mockResolvedValue([registerRow]);
    vi.mocked(deliverBookingRegisterCsv).mockResolvedValue('downloaded');
  });

  it('shows the preserved vehicle and council in Trip Details', async () => {
    renderWithQuery(<TripLicensingDetails tripId="trip-1" />);
    expect(await screen.findByText('KX23 EHE')).toBeInTheDocument();
    expect(screen.getByText('Milton Keynes Council')).toBeInTheDocument();
    expect(screen.getByText('Not verified')).toBeInTheDocument();
    expect(fetchTripLicensingDetails).toHaveBeenCalledWith('trip-1');
  });

  it('previews a cancelled booking and exports the retrieved register', async () => {
    renderWithQuery(<BookingRegisterDialog open onOpenChange={() => undefined} />);
    expect(await screen.findByText('MK001')).toBeInTheDocument();
    expect(screen.getByText('1 record found')).toBeInTheDocument();
    expect(screen.getByText('cancelled')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
    await waitFor(() => expect(deliverBookingRegisterCsv).toHaveBeenCalled());
    expect(vi.mocked(deliverBookingRegisterCsv).mock.calls[0][1]).toEqual([registerRow]);
    expect(vi.mocked(deliverBookingRegisterCsv).mock.calls[0][0]).toContain('all-councils.csv');
  });
});
