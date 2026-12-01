import { describe, expect, it, vi } from 'vitest';
import { countCurrentDriverSubmissions, fetchFleetSidebarSubmissionCounts } from '../fleetSidebarSubmissionCounts';
import { adminLookupByIds, adminPageSelect } from '../adminPageGatedData';

vi.mock('../adminPageGatedData', () => ({ adminLookupByIds: vi.fn(), adminPageSelect: vi.fn() }));

describe('fleet submission badges', () => {
  it('counts new submissions once, excluding removed drivers and unassigned rows', () => {
    expect(countCurrentDriverSubmissions([
      { id: 'insurance', driver_id: 'active' }, { id: 'insurance', driver_id: 'active' },
      { id: 'mot', driver_id: 'active' }, { id: 'old', driver_id: 'removed' },
      { id: 'deleted', driver_id: 'deleted' }, { id: 'unassigned', driver_id: null },
    ], [
      { id: 'active', deleted_at: null, driver_status: 'active' },
      { id: 'removed', deleted_at: '2026-12-01', driver_status: 'active' },
      { id: 'deleted', deleted_at: null, driver_status: 'deleted' },
    ])).toBe(2);
  });

  it('does not request submission data for unavailable pages', async () => {
    vi.clearAllMocks();
    expect(await fetchFleetSidebarSubmissionCounts(() => false)).toEqual({ pendingDriverDocuments: 0, pendingVehicles: 0 });
    expect(adminPageSelect).not.toHaveBeenCalled();
  });

  it('counts pending current document uploads and pending non-archived vehicles through their existing pages', async () => {
    vi.clearAllMocks();
    vi.mocked(adminPageSelect).mockResolvedValue({ rows: [{ id: 'new', driver_id: 'active' }], count: null });
    vi.mocked(adminLookupByIds).mockResolvedValue([{ id: 'active', deleted_at: null, driver_status: 'active' }]);
    expect(await fetchFleetSidebarSubmissionCounts(() => true)).toEqual({ pendingDriverDocuments: 1, pendingVehicles: 1 });
    expect(adminPageSelect).toHaveBeenCalledWith('drivers', 'documents', expect.objectContaining({ filters: [
      { op: 'eq', col: 'status', val: 'pending' }, { op: 'eq', col: 'is_current', val: true }, { op: 'not_null', col: 'file_url' },
    ] }));
    expect(adminPageSelect).toHaveBeenCalledWith('vehicles', 'vehicles', expect.objectContaining({
      filters: [{ op: 'eq', col: 'approval_status', val: 'pending' }],
      or_groups: [[{ op: 'is_null', col: 'operational_status' }], [{ op: 'neq', col: 'operational_status', val: 'archived' }]],
    }));
  });
});