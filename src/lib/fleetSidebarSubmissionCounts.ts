import { adminLookupByIds, adminPageSelect, type AdminPageFilter } from '@/lib/adminPageGatedData';

type Submission = { id: string; driver_id: string | null };
type Driver = { id: string; deleted_at: string | null; driver_status: string | null };

export function countCurrentDriverSubmissions(submissions: Submission[], drivers: Driver[]): number {
  const currentDrivers = new Set(drivers.filter((driver) => !driver.deleted_at && driver.driver_status !== 'deleted').map((driver) => driver.id));
  return new Set(submissions.filter((submission) => submission.driver_id && currentDrivers.has(submission.driver_id)).map((submission) => submission.id)).size;
}

async function pendingCount(page: 'drivers' | 'vehicles', table: 'documents' | 'vehicles', filters: AdminPageFilter[], or_groups?: AdminPageFilter[][]): Promise<number> {
  const submissions: Submission[] = [];
  const pageSize = 500;
  for (let offset = 0; ; offset += pageSize) {
    const { rows } = await adminPageSelect<Submission>(page, table, {
      columns: ['id', 'driver_id'], filters, or_groups,
      order: [{ col: 'id', asc: true }], limit: pageSize, offset,
    });
    submissions.push(...rows);
    if (rows.length < pageSize) break;
  }
  const drivers = await adminLookupByIds<Driver>(page, 'drivers', submissions.flatMap((row) => row.driver_id ? [row.driver_id] : []), ['id', 'deleted_at', 'driver_status']);
  return countCurrentDriverSubmissions(submissions, drivers);
}

/** Presentation counts use existing page-authorized reads; never widen staff access. */
export async function fetchFleetSidebarSubmissionCounts(canAccessPage: (page: string) => boolean) {
  const [pendingDriverDocuments, pendingVehicles] = await Promise.all([
    canAccessPage('drivers') ? pendingCount('drivers', 'documents', [
      { op: 'eq', col: 'status', val: 'pending' },
      { op: 'eq', col: 'is_current', val: true },
      { op: 'not_null', col: 'file_url' },
    ]) : Promise.resolve(0),
    canAccessPage('vehicles') ? pendingCount('vehicles', 'vehicles', [
      { op: 'eq', col: 'approval_status', val: 'pending' },
    ], [
      [{ op: 'is_null', col: 'operational_status' }],
      [{ op: 'neq', col: 'operational_status', val: 'archived' }],
    ]) : Promise.resolve(0),
  ]);
  return { pendingDriverDocuments, pendingVehicles };
}