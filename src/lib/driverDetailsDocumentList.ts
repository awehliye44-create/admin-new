/**
 * Driver Details → Documents rows for one assigned service area.
 * Active area rules only. Mandatory and optional both appear.
 * Completion ignores optional rows. Vehicle documents stay on the active vehicle.
 */

import { isVehicleScopedDocumentSlug } from '@/lib/adminDriverDocumentChecklist';
import {
  isDocumentExpired,
  isDocumentExpiringSoon,
} from '@/lib/driverDocumentCompliance';
import { getDaysUntilExpiryLondon } from '@/lib/documentExpiryLondon';

export type DriverDetailsDocumentRequirement = 'mandatory' | 'optional';

export type DriverDetailsDocumentStatus =
  | 'missing'
  | 'not_uploaded'
  | 'rejected'
  | 'pending'
  | 'expired'
  | 'expiring_soon'
  | 'valid';

export type AssignedServiceAreaDocumentRule = {
  doc_type_id: string;
  mandatory: boolean;
  is_active: boolean;
  display_in_driver_app: boolean;
  expiry_required: boolean;
  sort_order?: number | null;
};

export type AssignedServiceAreaDocumentType = {
  id: string;
  slug: string;
  name: string;
  is_active?: boolean;
};

export type ConfiguredDriverDocumentType = {
  slug: string;
  name: string;
  hasExpiry: boolean;
  mandatory: boolean;
  vehicleScoped: boolean;
  sortOrder: number;
};

export type DriverDetailsListedDocument = {
  document_type: string;
  status: string;
  expiry_date: string | null;
  file_url: string | null;
  vehicle_id: string | null;
};

/** Presentation only: never changes vehicle assignments or eligibility. */
export function selectDriverDetailsVehicle<T extends {
  driver_id: string;
  operational_status?: string | null;
  is_trip_active?: boolean | null;
  is_primary?: boolean;
}>(vehicles: T[], driverId: string): T | null {
  const assigned = vehicles.filter(
    (vehicle) => vehicle.driver_id === driverId && vehicle.operational_status !== 'archived',
  );
  return assigned.find((vehicle) => vehicle.is_trip_active)
    ?? assigned.find((vehicle) => vehicle.is_primary)
    ?? assigned[0]
    ?? null;
}

export type DriverDetailsDocumentRow<T extends DriverDetailsListedDocument> = {
  name: string;
  slug: string;
  requirement: DriverDetailsDocumentRequirement;
  vehicleScoped: boolean;
  status: DriverDetailsDocumentStatus;
  daysLeft: number | null;
  fileUrl: string | null;
  doc: T | null;
};

export type DriverDetailsMandatoryCompletion = {
  mandatoryCount: number;
  optionalCount: number;
  approvedMandatory: number;
  blockingMandatory: number;
  /** True when every mandatory row is approved. Optional rows are ignored. */
  complete: boolean;
};

const APPROVED_STATUSES = new Set<DriverDetailsDocumentStatus>(['valid', 'expiring_soon']);
const BLOCKING_STATUSES = new Set<DriverDetailsDocumentStatus>([
  'missing',
  'expired',
  'rejected',
  'pending',
]);

/** Active rules on this service area. No global is_required and no other area. */
export function configuredDocumentTypesForServiceArea(
  types: AssignedServiceAreaDocumentType[],
  rules: AssignedServiceAreaDocumentRule[],
  scope: 'display' | 'approval' = 'display',
): ConfiguredDriverDocumentType[] {
  const configured: ConfiguredDriverDocumentType[] = [];
  for (const type of types) {
    if (type.is_active === false) continue;
    const rule = rules.find((candidate) => candidate.doc_type_id === type.id);
    if (!rule || rule.is_active !== true) continue;
    if (scope === 'display' && rule.display_in_driver_app !== true) continue;
    configured.push({
      slug: type.slug,
      name: type.name,
      hasExpiry: rule.expiry_required !== false,
      mandatory: rule.mandatory === true,
      vehicleScoped: isVehicleScopedDocumentSlug(type.slug),
      sortOrder: rule.sort_order ?? 0,
    });
  }
  configured.sort((left, right) => {
    if (left.sortOrder !== right.sortOrder) return left.sortOrder - right.sortOrder;
    return left.name.localeCompare(right.name);
  });
  return configured;
}

export function selectDriverDetailsDocument<T extends DriverDetailsListedDocument>(
  docs: T[],
  slug: string,
  vehicleScoped: boolean,
  activeVehicleId: string | null,
): T | null {
  return (
    docs.find((doc) => {
      if (doc.document_type !== slug) return false;
      if (vehicleScoped) return Boolean(activeVehicleId) && doc.vehicle_id === activeVehicleId;
      return doc.vehicle_id == null;
    }) ?? null
  );
}

export function driverDetailsDocumentStatus(
  doc: DriverDetailsListedDocument | null,
  mandatory: boolean,
): { status: DriverDetailsDocumentStatus; daysLeft: number | null } {
  if (!doc) {
    return { status: mandatory ? 'missing' : 'not_uploaded', daysLeft: null };
  }
  if (doc.status === 'rejected') return { status: 'rejected', daysLeft: null };
  if (doc.status !== 'approved') return { status: 'pending', daysLeft: null };
  if (doc.expiry_date) {
    const daysLeft = getDaysUntilExpiryLondon(doc.expiry_date);
    if (isDocumentExpired(doc.expiry_date)) return { status: 'expired', daysLeft };
    if (isDocumentExpiringSoon(doc.expiry_date, 30)) return { status: 'expiring_soon', daysLeft };
  }
  return { status: 'valid', daysLeft: null };
}

export function buildDriverDetailsDocumentRows<T extends DriverDetailsListedDocument>(
  types: ConfiguredDriverDocumentType[],
  docs: T[],
  activeVehicleId: string | null,
): DriverDetailsDocumentRow<T>[] {
  return types.map((type) => {
    const doc = selectDriverDetailsDocument(docs, type.slug, type.vehicleScoped, activeVehicleId);
    const { status, daysLeft } = driverDetailsDocumentStatus(doc, type.mandatory);
    return {
      name: type.name,
      slug: type.slug,
      requirement: type.mandatory ? 'mandatory' : 'optional',
      vehicleScoped: type.vehicleScoped,
      status,
      daysLeft,
      fileUrl: doc?.file_url ?? null,
      doc,
    };
  });
}

export function driverDetailsMandatoryCompletion(
  rows: Array<Pick<DriverDetailsDocumentRow<DriverDetailsListedDocument>, 'requirement' | 'status'>>,
): DriverDetailsMandatoryCompletion {
  const mandatory = rows.filter((row) => row.requirement === 'mandatory');
  const approvedMandatory = mandatory.filter((row) => APPROVED_STATUSES.has(row.status)).length;
  const blockingMandatory = mandatory.filter((row) => BLOCKING_STATUSES.has(row.status)).length;
  return {
    mandatoryCount: mandatory.length,
    optionalCount: rows.length - mandatory.length,
    approvedMandatory,
    blockingMandatory,
    complete: blockingMandatory === 0,
  };
}
