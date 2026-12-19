import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { VehicleRegistrationPlate } from '@/components/vehicles/VehicleRegistrationPlate';

describe('VehicleRegistrationPlate', () => {
  it('renders the shared yellow registration plate', () => {
    render(<VehicleRegistrationPlate registration="KX72 AZG" />);
    const plate = screen.getByText('KX72 AZG');
    expect(plate).toHaveClass('vehicle-registration-plate');
  });

  it('keeps released archived plates as plain text', () => {
    render(<VehicleRegistrationPlate registration="DELETED-abc" />);
    expect(screen.getByText('Released')).toBeInTheDocument();
    expect(screen.queryByText('DELETED-abc')).not.toBeInTheDocument();
  });
});
