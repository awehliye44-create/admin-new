/**
 * Lock: passenger_map_nearby_drivers decorative eligibility + 8 km default.
 * Does not rewrite an operator-saved singleton radius. Not dispatch.
 */
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = path.join(__dirname, '../../..');
const MIGRATION =
  'supabase/migrations/20261213180000_passenger_map_nearby_drivers_eligibility.sql';

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('customerNearbyDriversEligibilityLock', () => {
  const sql = read(MIGRATION);

  it('sets 8000 m as the new column default without UPDATE of singleton', () => {
    expect(sql).toContain('ALTER COLUMN customer_nearby_drivers_radius_meters SET DEFAULT 8000');
    expect(sql).not.toMatch(
      /UPDATE public\.global_dispatch_settings[\s\S]*customer_nearby_drivers_radius_meters/,
    );
  });

  it('applies presence, frozen, idle, approval, service-area and documents gates', () => {
    expect(sql).toContain('driver_passes_dispatch_online_availability_gate');
    expect(sql).toContain('driver_location_is_frozen');
    expect(sql).toContain('current_trip_id IS NULL');
    expect(sql).toContain("approval_status::text, '')) = 'approved'");
    expect(sql).toContain('documents_approved');
    expect(sql).toContain('point_in_polygon');
    expect(sql).toContain('driver_service_areas');
    expect(sql).toContain('last_heartbeat_at');
  });

  it('does not call dispatch_trip_offers or change wave radii', () => {
    expect(sql).not.toMatch(/PERFORM public\.dispatch_trip_offers|FROM public\.dispatch_trip_offers/);
    expect(sql).not.toContain('start_radius_meters');
    expect(sql).not.toContain('expand_radius_meters');
    expect(sql).toContain('Not a dispatch radius');
  });

  it('does not rewrite find_nearby_drivers', () => {
    expect(sql).not.toMatch(/CREATE OR REPLACE FUNCTION public\.find_nearby_drivers/);
  });

  it('keeps authenticated execute and drops the old 5-arg overload', () => {
    expect(sql).toContain(
      'DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer)',
    );
    expect(sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) TO authenticated, service_role',
    );
  });
});
