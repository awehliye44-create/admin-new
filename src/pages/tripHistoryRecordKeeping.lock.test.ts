/**
 * Lock: Trip History record-keeping must not disappear from Admin again.
 * Export Records, 24-month CSV/PDF, preserved registration and licensing council
 * stay on the existing Trip History page.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '../..');

function read(rel: string): string {
  return readFileSync(join(ROOT, rel), 'utf8');
}

describe('Trip History record keeping lock', () => {
  it('keeps Export Records, booking register dialog and licensing details on Trip History', () => {
    const page = read('src/pages/TripHistory.tsx');
    expect(page).toContain('Export Records');
    expect(page).toContain('BookingRegisterDialog');
    expect(page).toContain('TripLicensingDetails');
    expect(page).toContain('vehicle_registration_snapshot');
    expect(page).toContain('licensing_council_snapshot');
    expect(page).toContain('VehicleRegistrationPlate');
  });

  it('offers Last 24 months CSV and PDF export with council filtering', () => {
    const dialog = read('src/components/trips/BookingRegisterDialog.tsx');
    expect(dialog).toContain("label: 'Last 24 months'");
    expect(dialog).toContain('Export CSV');
    expect(dialog).toContain('Export PDF');
    expect(dialog).toContain('Licensing council filter');
  });

  it('exports stored registration and council rather than live profile values', () => {
    const lib = read('src/lib/tripLicensingRegister.ts');
    expect(lib).toContain("'Vehicle registration'");
    expect(lib).toContain("'Licensing council'");
    expect(lib).toContain('nothing is filled in from current driver, vehicle or customer profiles');
    expect(lib).toContain('offset += page.length');
  });

  it('keeps the already-applied retention and snapshot migrations in source control', () => {
    const retention = read('supabase/migrations/20261218064757_f9b444ca-b9e3-4d62-88fd-87ac9d3f6cde.sql');
    expect(retention).toContain('trip_record_retention_anchor');
    expect(retention).toContain('enforce_trip_booking_retention');
    expect(retention).toContain('24 months');
    const snapshots = read('supabase/migrations/20261216234931_ac0aa8cb-1ade-4e14-b05d-479d30eb7085.sql');
    expect(snapshots).toContain('vehicle_registration_snapshot');
    expect(snapshots).toContain('licensing_council_snapshot');
    const allowlist = read('supabase/migrations/20270419120000_trip_history_licensing_snapshot_page_select.sql');
    expect(allowlist).toContain('vehicle_registration_snapshot');
    expect(allowlist).toContain('licensing_council_snapshot');
  });
});
