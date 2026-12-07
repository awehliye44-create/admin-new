/**
 * Lock — customer_live_locations Driver SELECT must require 1127 m proximity.
 * Never reintroduce a non-proximity assigned-driver Realtime read policy.
 */
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.join(__dirname, '..');
const migration = fs.readFileSync(
  path.join(
    ROOT,
    'supabase/migrations/20270310195000_customer_live_locations_driver_read_proximity_ssot.sql',
  ),
  'utf8',
);

describe('customer_live_locations driver read proximity SSOT', () => {
  it('drops the legacy non-proximity assigned-driver SELECT policy', () => {
    expect(migration).toContain(
      'Assigned driver can read passenger live location before pickup',
    );
    expect(migration).toMatch(/DROP POLICY IF EXISTS[\s\S]*Assigned driver can read/);
  });

  it('recreates SELECT with haversine ≤ 1127 and full pre-pickup status allow-list', () => {
    expect(migration).toContain('haversine_meters');
    expect(migration).toContain('1127');
    expect(migration).toContain('driver_assigned');
    expect(migration).toContain('at_pickup');
    expect(migration).toContain('pickup_waiting');
    expect(migration).toContain('d.user_id = auth.uid()');
    expect(migration).toContain('d.current_lat IS NOT NULL');
  });

  it('does not CREATE a SELECT policy without proximity', () => {
    // After DROP, the only CREATE POLICY in this migration must include haversine.
    const creates = migration.match(/CREATE POLICY[\s\S]*?;/g) ?? [];
    expect(creates.length).toBe(1);
    expect(creates[0]).toContain('haversine_meters');
    expect(creates[0]).toContain('1127');
  });
});
