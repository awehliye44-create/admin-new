export interface RegionStats {
  drivers: number;
  serviceAreas: number;
}

type RegionRow = { id: string };
type ServiceAreaRow = { id: string; region_id: string | null };
type DriverRow = {
  service_area_id: string | null;
  deleted_at: string | null;
  /** Legacy denormalised label; service_area_id remains authoritative. */
  region_id?: string | null;
};

export function buildRegionStats(
  regions: RegionRow[],
  serviceAreas: ServiceAreaRow[],
  drivers: DriverRow[],
): Record<string, RegionStats> {
  const stats: Record<string, RegionStats> = Object.fromEntries(
    regions.map((region) => [region.id, { drivers: 0, serviceAreas: 0 }]),
  );
  const serviceAreaById = new Map(serviceAreas.map((area) => [area.id, area]));

  for (const area of serviceAreas) {
    if (area.region_id && stats[area.region_id]) {
      stats[area.region_id].serviceAreas += 1;
    }
  }

  for (const driver of drivers) {
    if (driver.deleted_at !== null || !driver.service_area_id) continue;
    const regionId = serviceAreaById.get(driver.service_area_id)?.region_id;
    if (regionId && stats[regionId]) {
      stats[regionId].drivers += 1;
    }
  }

  return stats;
}
