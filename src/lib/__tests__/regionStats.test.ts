import { describe, expect, it } from 'vitest';
import { buildRegionStats } from '../regionStats';

const regions = [
  { id: 'somalia' },
  { id: 'uganda' },
  { id: 'uk' },
];
const serviceAreas = [
  { id: 'banadir', region_id: 'somalia' },
  { id: 'kampala', region_id: 'uganda' },
  { id: 'milton-keynes', region_id: 'uk' },
];

describe('buildRegionStats', () => {
  it('does not count the deleted drivers currently labelled Somalia and Uganda', () => {
    const stats = buildRegionStats(regions, serviceAreas, [
      { service_area_id: null, deleted_at: '2026-09-04T22:26:42Z', region_id: 'somalia' },
      { service_area_id: 'milton-keynes', deleted_at: '2026-09-04T22:20:33Z', region_id: 'uganda' },
      { service_area_id: 'milton-keynes', deleted_at: null, region_id: 'uk' },
    ]);

    expect(stats.somalia).toEqual({ drivers: 0, serviceAreas: 1 });
    expect(stats.uganda).toEqual({ drivers: 0, serviceAreas: 1 });
    expect(stats.uk).toEqual({ drivers: 1, serviceAreas: 1 });
  });

  it('uses the service area assignment instead of a stale driver region label', () => {
    const stats = buildRegionStats(regions, serviceAreas, [
      { service_area_id: 'kampala', deleted_at: null, region_id: 'somalia' },
    ]);

    expect(stats.somalia.drivers).toBe(0);
    expect(stats.uganda.drivers).toBe(1);
  });

  it('does not count a current driver without a service area assignment', () => {
    const stats = buildRegionStats(regions, serviceAreas, [
      { service_area_id: null, deleted_at: null, region_id: 'somalia' },
    ]);

    expect(stats.somalia.drivers).toBe(0);
  });
});
