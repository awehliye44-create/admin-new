import { describe, expect, it } from 'vitest';
import {
  buildDriverDetailsDocumentRows,
  configuredDocumentTypesForServiceArea,
  driverDetailsMandatoryCompletion,
  selectDriverDetailsVehicle,
  type AssignedServiceAreaDocumentRule,
  type AssignedServiceAreaDocumentType,
  type DriverDetailsListedDocument,
} from '@/lib/driverDetailsDocumentList';

const licence: AssignedServiceAreaDocumentType = {
  id: 'type-licence',
  slug: 'private_hire_driver_licence',
  name: 'Private hire driver licence',
  is_active: true,
};
const insurance: AssignedServiceAreaDocumentType = {
  id: 'type-insurance',
  slug: 'private_hire_insurance',
  name: 'Private hire insurance',
  is_active: true,
};
const extra: AssignedServiceAreaDocumentType = {
  id: 'type-extra',
  slug: 'additional_insurance_document',
  name: 'Additional insurance',
  is_active: true,
};
const hidden: AssignedServiceAreaDocumentType = {
  id: 'type-hidden',
  slug: 'dvla_check_code',
  name: 'DVLA check code',
  is_active: true,
};
const inactiveType: AssignedServiceAreaDocumentType = {
  id: 'type-old',
  slug: 'old_licence',
  name: 'Old licence',
  is_active: false,
};

function rule(
  type: AssignedServiceAreaDocumentType,
  patch: Partial<AssignedServiceAreaDocumentRule> = {},
): AssignedServiceAreaDocumentRule {
  return {
    doc_type_id: type.id,
    mandatory: true,
    is_active: true,
    display_in_driver_app: true,
    expiry_required: true,
    sort_order: 1,
    ...patch,
  };
}

function doc(
  patch: Partial<DriverDetailsListedDocument> & Pick<DriverDetailsListedDocument, 'document_type'>,
): DriverDetailsListedDocument {
  return {
    status: 'approved',
    expiry_date: '2099-01-01',
    file_url: 'file://doc',
    vehicle_id: null,
    ...patch,
  };
}

describe('Driver Details document list', () => {
  const rules = [
    rule(licence, { mandatory: true, sort_order: 2 }),
    rule(insurance, { mandatory: true, sort_order: 1 }),
    rule(extra, { mandatory: false, sort_order: 3 }),
    rule(hidden, { mandatory: false, sort_order: 4, is_active: true }),
    rule(inactiveType, { is_active: false, sort_order: 0 }),
  ];

  it('lists every active service-area type, mandatory and optional, with no global fallback', () => {
    const types = configuredDocumentTypesForServiceArea(
      [licence, insurance, extra, hidden, inactiveType, { id: 'global-only', slug: 'passport', name: 'Passport', is_active: true }],
      rules,
    );
    expect(types.map((type) => type.slug)).toEqual([
      'private_hire_insurance',
      'private_hire_driver_licence',
      'additional_insurance_document',
      'dvla_check_code',
    ]);
    expect(types.find((type) => type.slug === 'private_hire_driver_licence')?.mandatory).toBe(true);
    expect(types.find((type) => type.slug === 'additional_insurance_document')?.mandatory).toBe(false);
    expect(types.find((type) => type.slug === 'private_hire_insurance')?.vehicleScoped).toBe(true);
    expect(types.find((type) => type.slug === 'private_hire_driver_licence')?.vehicleScoped).toBe(false);
  });

  it('shows a missing optional row and does not count it toward completion', () => {
    const types = configuredDocumentTypesForServiceArea([licence, extra], [
      rule(licence, { mandatory: true }),
      rule(extra, { mandatory: false }),
    ]);
    const rows = buildDriverDetailsDocumentRows(
      types,
      [doc({ document_type: 'private_hire_driver_licence', vehicle_id: null })],
      'vehicle-active',
    );
    const optional = rows.find((row) => row.slug === 'additional_insurance_document');
    expect(optional?.requirement).toBe('optional');
    expect(optional?.status).toBe('not_uploaded');
    expect(optional?.doc).toBeNull();
    expect(driverDetailsMandatoryCompletion(rows)).toEqual({
      mandatoryCount: 1,
      optionalCount: 1,
      approvedMandatory: 1,
      blockingMandatory: 0,
      complete: true,
    });
  });

  it('hides optional UTR when Show in Driver App is off even while its area rule is active', () => {
    const utr = { id: 'type-utr', slug: 'utr_number', name: 'UTR (Unique Taxpayer Reference)' };
    const types = configuredDocumentTypesForServiceArea([licence, utr], [
      rule(licence),
      rule(utr, { mandatory: false, is_active: true, display_in_driver_app: false }),
    ]);
    expect(types.map((type) => type.slug)).toEqual([licence.slug]);
    const enabled = configuredDocumentTypesForServiceArea([utr], [rule(utr, { mandatory: false })]);
    expect(enabled.map((type) => type.slug)).toEqual(['utr_number']);
  });

  it('does not change driver approval requirements when a mandatory document is hidden from display', () => {
    const rules = [rule(licence, { display_in_driver_app: false })];
    const approvalTypes = configuredDocumentTypesForServiceArea([licence], rules, 'approval');
    expect(driverDetailsMandatoryCompletion(buildDriverDetailsDocumentRows(approvalTypes, [], null)))
      .toMatchObject({ mandatoryCount: 1, blockingMandatory: 1, complete: false });
    expect(configuredDocumentTypesForServiceArea([licence], rules)).toEqual([]);
  });

  it('counts a missing mandatory document as blocking and leaves an approved optional out of the total', () => {
    const types = configuredDocumentTypesForServiceArea([licence, extra], [
      rule(licence, { mandatory: true }),
      rule(extra, { mandatory: false }),
    ]);
    const rows = buildDriverDetailsDocumentRows(
      types,
      [doc({ document_type: 'additional_insurance_document', vehicle_id: 'vehicle-active' })],
      'vehicle-active',
    );
    expect(rows.find((row) => row.slug === 'private_hire_driver_licence')).toMatchObject({
      requirement: 'mandatory',
      status: 'missing',
    });
    expect(driverDetailsMandatoryCompletion(rows)).toMatchObject({
      mandatoryCount: 1,
      optionalCount: 1,
      approvedMandatory: 0,
      blockingMandatory: 1,
      complete: false,
    });
  });

  it('keeps the active vehicle document apart from driver documents and other vehicles', () => {
    const types = configuredDocumentTypesForServiceArea([licence, insurance], [
      rule(licence, { mandatory: true, sort_order: 1 }),
      rule(insurance, { mandatory: true, sort_order: 2 }),
    ]);
    const rows = buildDriverDetailsDocumentRows(
      types,
      [
        doc({ document_type: 'private_hire_driver_licence', vehicle_id: 'vehicle-other', file_url: 'wrong-driver' }),
        doc({ document_type: 'private_hire_driver_licence', vehicle_id: null, file_url: 'driver-file' }),
        doc({ document_type: 'private_hire_insurance', vehicle_id: 'vehicle-other', file_url: 'other-vehicle' }),
        doc({ document_type: 'private_hire_insurance', vehicle_id: 'vehicle-active', file_url: 'active-vehicle' }),
      ],
      'vehicle-active',
    );
    expect(rows.find((row) => row.slug === 'private_hire_driver_licence')?.fileUrl).toBe('driver-file');
    expect(rows.find((row) => row.slug === 'private_hire_insurance')?.fileUrl).toBe('active-vehicle');
  });

  it('does not borrow another vehicle file when this driver has no active vehicle', () => {
    const types = configuredDocumentTypesForServiceArea([insurance], [rule(insurance)]);
    const rows = buildDriverDetailsDocumentRows(
      types,
      [doc({ document_type: 'private_hire_insurance', vehicle_id: 'vehicle-other' })],
      null,
    );
    expect(rows[0]).toMatchObject({ requirement: 'mandatory', status: 'missing', doc: null });
  });

  it('lists insurance and MOT once despite duplicate files and files for other vehicles', () => {
    const mot = { id: 'type-mot', slug: 'mot_certificate', name: 'MOT Test Certificate' };
    const types = configuredDocumentTypesForServiceArea([insurance, mot], [rule(insurance), rule(mot)]);
    const rows = buildDriverDetailsDocumentRows(types, [
      doc({ document_type: insurance.slug, vehicle_id: 'current', file_url: 'latest-insurance' }),
      doc({ document_type: insurance.slug, vehicle_id: 'current', file_url: 'duplicate-insurance' }),
      doc({ document_type: insurance.slug, vehicle_id: 'old' }),
      doc({ document_type: mot.slug, vehicle_id: 'current', file_url: 'latest-mot' }),
      doc({ document_type: mot.slug, vehicle_id: 'current', file_url: 'duplicate-mot' }),
      doc({ document_type: 'unconfigured', vehicle_id: null }),
    ], 'current');
    expect(rows.map((row) => row.slug)).toEqual([mot.slug, insurance.slug]);
    expect(rows.find((row) => row.slug === insurance.slug)?.fileUrl).toBe('latest-insurance');
    expect(rows.find((row) => row.slug === mot.slug)?.fileUrl).toBe('latest-mot');
  });

  it('shows only the current vehicle belonging to this driver, ahead of the primary or old vehicles', () => {
    const vehicles = [
      { id: 'other-driver', driver_id: 'other', is_trip_active: true },
      { id: 'archived', driver_id: 'driver', is_trip_active: true, operational_status: 'archived' },
      { id: 'primary', driver_id: 'driver', is_primary: true },
      { id: 'current', driver_id: 'driver', is_trip_active: true },
    ];
    expect(selectDriverDetailsVehicle(vehicles, 'driver')?.id).toBe('current');
    expect(selectDriverDetailsVehicle(vehicles.filter((v) => v.id !== 'current'), 'driver')?.id).toBe('primary');
    expect(selectDriverDetailsVehicle(vehicles, 'unassigned')).toBeNull();
  });
});
