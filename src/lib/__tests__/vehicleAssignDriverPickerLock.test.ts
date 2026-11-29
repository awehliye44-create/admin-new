/**
 * LOCK — Shared-fleet assign / return permanently removed from Admin client.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('vehicle assign driver picker lock (removed)', () => {
  it('Vehicles page and lifecycle lib have no shared-assign / return APIs', () => {
    const page = read('src/pages/Vehicles.tsx');
    const lib = read('src/lib/vehicleLifecycleAdmin.ts');
    expect(page).not.toContain('adminAssignSharedVehicle');
    expect(page).not.toContain('Return to fleet');
    expect(page).not.toContain('Assign shared vehicle');
    expect(lib).not.toContain('export async function adminAssignSharedVehicle');
    expect(lib).not.toContain('export async function adminReturnSharedVehicleAssignment');
  });

  it('single-vehicle migration still FEATURE_REMOVED server RPCs', () => {
    const sql = read(
      'supabase/migrations/20270307110000_single_vehicle_inplace_update_and_invariants.sql',
    );
    expect(sql).toContain("'code', 'FEATURE_REMOVED'");
    expect(sql).toContain('admin_assign_shared_vehicle');
  });
});
