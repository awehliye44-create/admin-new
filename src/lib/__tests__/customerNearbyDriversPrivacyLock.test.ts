/**
 * Lock: passenger_map nearby fleet privacy (HMAC markers, Finding trip bind,
 * burst limiter). Must not ship raw drivers.id. Not dispatch.
 */
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = path.join(__dirname, '../../..');
const MIGRATION =
  'supabase/migrations/20261213200000_passenger_map_nearby_privacy.sql';

function read(rel: string): string {
  return fs.readFileSync(path.join(ROOT, rel), 'utf8');
}

describe('customerNearbyDriversPrivacyLock', () => {
  const sql = read(MIGRATION);

  it('derives marker ids with hmac and never selects dll.driver_id as the output id', () => {
    expect(sql).toContain('extensions.hmac(');
    expect(sql).toContain('passenger_map_marker_secret');
    expect(sql).not.toMatch(/SELECT\s+dll\.driver_id\s*,/);
    expect(sql).toContain('REVOKE ALL ON TABLE public.passenger_map_marker_secret FROM PUBLIC, anon, authenticated');
  });

  it('binds Finding to owned trip pickup and treats Home coords as a snapped hint', () => {
    expect(sql).toContain("v_context = 'finding'");
    expect(sql).toContain('IF p_trip_id IS NULL OR v_uid IS NULL THEN');
    expect(sql).toContain('t.pickup_latitude');
    expect(sql).toContain('c.user_id = v_uid');
    expect(sql).toContain("'completed', 'complete', 'finished'");
    expect(sql).toContain("'cancelled', 'canceled'");
    expect(sql).toContain('passenger_map_snap_degrees');
    expect(sql).toContain("v_context = 'home' AND v_service_area_id IS NULL");
  });

  it('rate-limits with burst/sustained windows and raises a client-keep-previous code', () => {
    expect(sql).toContain('v_hits10 >= 8');
    expect(sql).toContain('v_hits60 >= 16');
    expect(sql).toContain('NEARBY_FLEET_RATE_LIMITED');
    expect(sql).toContain('UNLOGGED TABLE');
    expect(sql).toContain('ON CONFLICT (user_id) DO NOTHING');
    expect(sql).toContain('RETURNING user_id INTO v_inserted');
    expect(sql).toContain("FUNCTION public.passenger_map_nearby_rate_allow(p_user_id uuid)");
    expect(sql).toMatch(/passenger_map_nearby_rate_allow[\s\S]*SECURITY DEFINER/);
    expect(sql).toContain("window_60s_start < v_now - interval '24 hours'");
    expect(sql).toContain('LIMIT 32');
    expect(sql).toContain('IF v_hits10 = 0 OR v_hits60 <= 2 THEN');
    expect(sql).toContain(
      'DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer);',
    );
    expect(sql).toContain(
      'DROP FUNCTION IF EXISTS public.passenger_map_nearby_drivers(double precision, double precision, double precision, integer, integer, uuid);',
    );
    expect(sql).not.toMatch(/FROM public\.dispatch_trip_offers/);
  });

  it('nulls speed, buckets timestamps, denies anon, pins search_path', () => {
    expect(sql).toContain('NULL::real AS speed');
    expect(sql).toContain('date_trunc(\'second\', dll.updated_at)');
    expect(sql).toContain("v_role = 'anon'");
    expect(sql).toContain("SET search_path TO 'public', 'extensions'");
    expect(sql).toContain('GRANT EXECUTE');
    expect(sql).toContain('authenticated, service_role');
  });
});
