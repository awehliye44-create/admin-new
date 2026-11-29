/**
 * LOCK — In-place document overwrite (Owner FINAL).
 * Renewals UPDATE the existing logical documents row; one current per driver+type;
 * superseded storage queued for durable cleanup. No operational accumulation.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = join(__dirname, '../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('document in-place overwrite lock', () => {
  const mig = read(
    'supabase/migrations/20270307120000_document_inplace_overwrite_and_one_current_type.sql',
  );

  it('defines one-current-per-driver-type unique index', () => {
    expect(mig).toContain('uniq_documents_one_current_per_driver_type');
    expect(mig).toContain('DROP INDEX IF EXISTS public.uniq_documents_driver_vehicle_type_current');
    expect(mig).toContain('DROP INDEX IF EXISTS public.uniq_documents_driver_type_current_no_vehicle');
  });

  it('submit_driver_document overwrites in place with FOR UPDATE', () => {
    expect(mig).toContain('CREATE OR REPLACE FUNCTION public.submit_driver_document');
    expect(mig).toContain('FOR UPDATE');
    expect(mig).toContain("'mode', 'in_place_overwrite'");
    expect(mig).toContain('STORAGE_OBJECT_MISSING');
    expect(mig).toContain('existing document preserved');
  });

  it('queues durable storage cleanup and does not accumulate document rows on renewal', () => {
    expect(mig).toContain('document_storage_cleanup_queue');
    expect(mig).toContain('enqueue_document_storage_cleanup');
    expect(mig).toContain('claim_document_storage_cleanup_batch');
    expect(mig).toContain('complete_document_storage_cleanup');
    expect(mig).toContain('process-document-storage-cleanup');
    expect(mig).toContain('document_storage_path_is_current_reference');
    expect(mig).toContain('skipped_still_current_reference');
    expect(mig).toContain('abandoned_at');
    expect(mig).toContain('document-storage-cleanup-every-5-min');
    expect(mig).toContain('document_storage_cleanup_queue_pending_uniq');
    expect(mig).toContain('onecab.document_inplace_overwrite');
    expect(mig).toContain('DOCUMENT_CURRENT_EXISTS');
    expect(mig).toContain('has_expiry');
    expect(mig).not.toContain('requires_expiry');
    expect(mig).not.toMatch(/INSERT INTO public\.documents[\s\S]*is_current,\s*true[\s\S]*superseded_by/);
  });

  it('protects legal_hold rows/paths and deletes superseded operational rows', () => {
    expect(mig).toContain('ADD COLUMN IF NOT EXISTS legal_hold boolean NOT NULL DEFAULT false');
    expect(mig).toContain('OR coalesce(d.legal_hold, false) = true');
    expect(mig).toContain('AND coalesce(d.legal_hold, false) = false');
    expect(mig).toMatch(
      /DELETE FROM public\.documents d\s+WHERE coalesce\(d\.is_current, true\) = false\s+AND coalesce\(d\.legal_hold, false\) = false/,
    );
    expect(mig).toContain('coalesce(v_doc.legal_hold, false) = false');
    expect(mig).toContain("onecab.document_operational_purge");
    expect(mig).toContain('CREATE OR REPLACE FUNCTION public.enforce_document_delete_lock');
  });

  it('Admin client no longer exports multi-vehicle switch/assign wrappers', () => {
    const lib = read('src/lib/vehicleLifecycleAdmin.ts');
    expect(lib).not.toContain('export async function adminAssignSharedVehicle');
    expect(lib).not.toContain('export async function adminSetTripActiveVehicle');
    expect(lib).not.toContain('export async function adminReactivateDriverVehicle');
    expect(lib).not.toContain('export async function adminReturnSharedVehicleAssignment');
    expect(lib).not.toContain('export async function adminListOpenVehicleAssignments');
    expect(lib).toContain('adminSuspendDriverVehicle');
  });
});
