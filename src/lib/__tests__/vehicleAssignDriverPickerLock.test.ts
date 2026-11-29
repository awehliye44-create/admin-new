/**
 * LOCK — Shared-fleet assign / return removed (single-vehicle architecture).
 * Historical RPC migrations remain for audit; runtime is FEATURE_REMOVED.
 * Fix code — never soften this lock to re-enable multi-vehicle assign UI.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('vehicle assign driver picker lock (single-vehicle)', () => {
  it('Vehicles page has no shared-assign / return-to-fleet UI', () => {
    const page = read('src/pages/Vehicles.tsx');
    expect(page).not.toContain('adminAssignSharedVehicle');
    expect(page).not.toContain('adminReturnSharedVehicleAssignment');
    expect(page).not.toContain('Return to fleet');
    expect(page).not.toContain('Assign shared vehicle');
    expect(page).not.toContain('Assign to driver');
    expect(page).not.toMatch(/Paste driver UUID/i);
  });

  it('client stubs shared-assign as FEATURE_REMOVED', () => {
    const lib = read('src/lib/vehicleLifecycleAdmin.ts');
    expect(lib).toContain('FEATURE_REMOVED');
    expect(lib).toContain('admin_assign_shared_vehicle');
    expect(lib).toContain('admin_return_shared_vehicle_assignment');
  });

  it('single-vehicle migration disables shared assign / return RPCs', () => {
    const sql = read(
      'supabase/migrations/20270307110000_single_vehicle_inplace_update_and_invariants.sql',
    );
    expect(sql).toContain("'code', 'FEATURE_REMOVED'");
    expect(sql).toContain('admin_assign_shared_vehicle');
    expect(sql).toContain('admin_return_shared_vehicle_assignment');
  });
});
