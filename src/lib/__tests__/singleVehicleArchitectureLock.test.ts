/**
 * LOCK — Single-vehicle architecture (owner FINAL REQUIREMENT).
 * ONE DRIVER → ONE CURRENT VEHICLE → ONE SA CHECKLIST.
 * Fix code — never soften this lock to restore multi-vehicle ops.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('single-vehicle architecture lock', () => {
  const migA = read('supabase/migrations/20270307100000_single_vehicle_architecture.sql');
  const migB = read(
    'supabase/migrations/20270307110000_single_vehicle_inplace_update_and_invariants.sql',
  );
  const vehicles = read('src/pages/Vehicles.tsx');
  const details = read('src/components/drivers/DriverDetailsDialog.tsx');
  const eligibility = read('supabase/functions/_shared/driverDocumentEligibility.ts');
  const list = read('src/lib/driverDetailsDocumentList.ts');

  it('defines resolve_current_vehicle_id and reconcile audit', () => {
    expect(migA).toContain('resolve_current_vehicle_id');
    expect(migA).toContain('vehicle_single_reconcile_report');
    expect(migA).toContain('null_doc_attached');
    expect(migA).toContain('driver_document_compliance_ssot');
  });

  it('enforces one current vehicle + in-place update + FEATURE_REMOVED multi-ops', () => {
    expect(migB).toContain('vehicles_one_current_per_driver');
    expect(migB).toContain('trg_vehicles_single_current_guard');
    expect(migB).toContain('trg_vehicles_block_update_during_active_trip');
    expect(migB).toContain("change_kind = ANY (ARRAY[");
    expect(migB).toContain("'in_place_update'");
    expect(migB).toContain("'mode', 'in_place_update'");
    expect(migB).toContain("'code', 'FEATURE_REMOVED'");
    expect(migB).toContain('admin_set_trip_active_vehicle');
    expect(migB).toContain('admin_reactivate_driver_vehicle');
    expect(migB).toContain('admin_assign_shared_vehicle');
  });

  it('Admin Vehicles page removes switch / assign / return / set-active actions', () => {
    expect(vehicles).not.toMatch(/>\s*Set Active\s*</);
    expect(vehicles).not.toContain('Assign to driver');
    expect(vehicles).not.toContain('Return to fleet');
    expect(vehicles).toContain('Single-vehicle');
    expect(vehicles).toContain('Suspend');
    expect(vehicles).toContain('Edit');
  });

  it('Admin vehicle edit cannot flip Primary / multi-vehicle selection', () => {
    const edit = read('src/components/vehicles/AdminVehicleEditDialog.tsx');
    expect(edit).not.toContain('Primary vehicle');
    expect(edit).not.toContain('is_primary: form.is_primary');
    expect(edit).toContain('Single-vehicle');
  });

  it('Driver Details binds one current vehicle checklist (not trip-active-only null)', () => {
    expect(details).toContain('activeVehicle = currentVehicle ?? null');
    expect(details).not.toContain('currentVehicle?.is_trip_active ? currentVehicle : null');
    expect(details).not.toContain('Reactivate (council clearance)');
    expect(details).not.toMatch(/>\s*Set Active\s*</);
    expect(details).not.toContain('Return to fleet');
    expect(list).toContain('selectDriverDetailsVehicle');
  });

  it('Edge eligibility scopes vehicle docs to currentVehicleId', () => {
    expect(eligibility).toContain('currentVehicleId');
    expect(eligibility).toContain('resolve_current_vehicle_id');
    expect(eligibility).toContain('vehicle_id');
    expect(eligibility).toContain('pickBestDocumentForSlug');
  });
});
