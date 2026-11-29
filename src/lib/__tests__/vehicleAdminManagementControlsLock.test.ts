/**
 * LOCK — Admin vehicle/document management controls (single-vehicle era).
 * Server authz (page RBAC), reason-gated suspend, soft history, no cascade deletes.
 * Multi-vehicle switch/assign/reactivate removed — see singleVehicleArchitectureLock.
 * Fix code — never soften this lock.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('vehicle admin management controls lock', () => {
  const mig = read(
    'supabase/migrations/20270305120000_vehicle_admin_management_controls.sql',
  );
  const single = read(
    'supabase/migrations/20270307110000_single_vehicle_inplace_update_and_invariants.sql',
  );
  const lib = read('src/lib/vehicleLifecycleAdmin.ts');
  const vehicles = read('src/pages/Vehicles.tsx');
  const details = read('src/components/drivers/DriverDetailsDialog.tsx');
  const docs = read('src/components/drivers/DriverDetailsDialog.tsx');
  const edit = read('src/components/vehicles/AdminVehicleEditDialog.tsx');

  it('lifecycle Admin RPCs use page RBAC, not has_role-only', () => {
    expect(mig).toMatch(/staff_has_any_page_access\(ARRAY\['vehicles',\s*'drivers'\]\)/);
    expect(mig).toMatch(/staff_has_any_page_access\(ARRAY\['documents',\s*'drivers'\]\)/);
    expect(mig).toContain('admin_suspend_driver_vehicle');
    expect(mig).toContain('admin_archive_driver_vehicle');
    expect(mig).toContain('admin_retire_document');
    expect(mig).toContain('REASON_REQUIRED');
    expect(mig).toContain('documents_preserved');
    expect(mig).not.toMatch(/DELETE\s+FROM\s+public\.documents/i);
    expect(mig).not.toMatch(/DELETE\s+FROM\s+public\.vehicles/i);
  });

  it('single-vehicle migration disables switch / reinstate / shared assign', () => {
    expect(single).toContain("'code', 'FEATURE_REMOVED'");
    expect(single).toContain('admin_set_trip_active_vehicle');
    expect(single).toContain('admin_reactivate_driver_vehicle');
    expect(single).toContain('admin_assign_shared_vehicle');
  });

  it('client routes edits through gated mutate; suspend remains', () => {
    expect(edit).toContain('adminPageMutate');
    expect(edit).toContain('rejection_reason');
    expect(edit).not.toMatch(/\.from\(['"]vehicles['"]\)\s*\.update/);
    expect(lib).toContain('admin_suspend_driver_vehicle');
    expect(lib).toContain('admin_archive_driver_vehicle');
    expect(lib).toContain('admin_retire_document');
    expect(lib).toContain('FEATURE_REMOVED');
  });

  it('Vehicles and Driver Details keep suspend/edit; remove multi-vehicle activation UI', () => {
    expect(vehicles).toContain('AdminVehicleReasonDialog');
    expect(vehicles).toContain('Suspend');
    expect(vehicles).not.toMatch(/>\s*Set Active\s*</);
    expect(vehicles).not.toContain('Assign to driver');
    expect(vehicles).not.toContain('Return to fleet');
    expect(details).toContain('AdminVehicleReasonDialog');
    expect(details).toContain('adminSuspendDriverVehicle');
    expect(details).not.toMatch(/>\s*Set Active\s*</);
    expect(details).not.toContain('Reactivate (council clearance)');
  });

  it('Driver Details keeps metadata/history tooling without deleting document rows', () => {
    expect(docs).toContain('Edit metadata');
    expect(docs).toContain('adminResolveDocumentVehicleLink');
    expect(docs).toContain('Ambiguous vehicle link');
    expect(docs).toContain('Vehicle documents retained for Admin history');
    expect(docs).not.toContain('adminRetireDocument');
    expect(docs).not.toContain('Delete permanently');
    expect(docs).not.toMatch(/adminPageMutate\('drivers', 'documents', 'delete'/);
  });
});
