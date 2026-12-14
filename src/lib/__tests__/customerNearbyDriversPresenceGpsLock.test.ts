/**
 * Lock: passenger_map_nearby_drivers idle GPS SSOT = driver_presence.
 * Must never depend on active-trip-only driver_live_locations for decorative fleet.
 * If this fails, fix the migration — never delete or soften the lock.
 */
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = path.join(__dirname, '../../..');
const CORRECTIVE =
  'supabase/migrations/20270314140000_passenger_map_nearby_drivers_presence_gps.sql';
const ELIGIBILITY =
  'supabase/migrations/20261213180000_passenger_map_nearby_drivers_eligibility.sql';

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

function functionBody(sql: string): string {
  const start = sql.indexOf('CREATE OR REPLACE FUNCTION public.passenger_map_nearby_drivers');
  const end = sql.indexOf('$function$;', start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return sql.slice(start, end);
}

describe('customerNearbyDriversPresenceGpsLock', () => {
  const sql = read(CORRECTIVE);
  const fn = functionBody(sql);
  const body = fn.slice(fn.indexOf('AS $function$'));

  it('is a new corrective migration (does not rewrite the eligibility file)', () => {
    expect(fs.existsSync(path.join(ROOT, CORRECTIVE))).toBe(true);
    expect(fs.existsSync(path.join(ROOT, ELIGIBILITY))).toBe(true);
    expect(read(ELIGIBILITY)).toContain('FROM public.driver_live_locations dll');
    expect(sql).not.toContain('UPDATE public.global_dispatch_settings');
  });

  it('reads idle GPS from driver_presence, not driver_live_locations', () => {
    expect(body).toContain('FROM public.drivers d');
    expect(body).toContain('INNER JOIN public.driver_presence dp ON dp.driver_id = d.id');
    expect(body).not.toMatch(/FROM public\.driver_live_locations|JOIN public\.driver_live_locations/);
    expect(body).not.toContain('dll.');
  });

  it('freshes GPS from sample timestamps only (not heartbeat / row updated_at)', () => {
    expect(body).toContain('COALESCE(dp.last_gps_sample_at, dp.last_location_at)');
    expect(body).toMatch(
      /COALESCE\(dp\.last_gps_sample_at, dp\.last_location_at\)\s*>\s*now\(\)\s*-\s*make_interval\(secs => v_stale\)/,
    );
    // Heartbeat is separate and cannot freshen coordinates.
    expect(body).toMatch(
      /dp\.last_heartbeat_at\s*>\s*now\(\)\s*-\s*make_interval\(secs => v_presence_max\)/,
    );
    expect(body).not.toMatch(/dp\.updated_at\s*>\s*now\(\)/);
    expect(body).toContain(
      'COALESCE(dp.last_gps_sample_at, dp.last_location_at) AS updated_at',
    );
  });

  it('preserves eligibility gates from the decorative fleet contract', () => {
    expect(body).toContain('driver_passes_dispatch_online_availability_gate');
    expect(body).toContain('current_trip_id IS NULL');
    expect(body).toContain("approval_status::text, '')) = 'approved'");
    expect(body).toContain("driver_status::text, '')) = 'active'");
    expect(body).toContain('documents_approved');
    expect(body).toContain('driver_location_is_frozen');
    expect(body).toContain('point_in_polygon');
    expect(body).toContain('driver_service_areas');
    expect(body).toContain("presence_health, 'healthy') IS DISTINCT FROM 'offline'");
    expect(body).toContain('customer_nearby_drivers_radius_meters');
    expect(body).toContain('presence_max_age_seconds');
  });

  it('does not change dispatch, find_nearby_drivers, or duplicate idle dll writes', () => {
    expect(sql).not.toMatch(/CREATE OR REPLACE FUNCTION public\.find_nearby_drivers/);
    expect(sql).not.toMatch(/PERFORM public\.dispatch_trip_offers|FROM public\.dispatch_trip_offers/);
    expect(sql).not.toMatch(/INSERT INTO public\.driver_live_locations|UPDATE public\.driver_live_locations/);
    expect(sql).not.toContain('submit_driver_location_sample');
  });

  it('keeps 6-arg contract and authenticated/service_role execute only', () => {
    expect(fn).toContain('p_vehicle_type_id uuid DEFAULT NULL');
    expect(sql).toContain(
      'REVOKE ALL ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) FROM PUBLIC, anon',
    );
    expect(sql).toContain(
      'GRANT EXECUTE ON FUNCTION public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid) TO authenticated, service_role',
    );
  });
});
