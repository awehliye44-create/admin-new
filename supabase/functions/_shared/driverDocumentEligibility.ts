import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import {
  isDocumentExpiredLondon,
  parseExpiryCalendarDate,
} from "./documentExpiryLondon.ts";
import { DRIVER_BLOCKED_REASON, type DriverBlockedReason } from "./driverEligibility.ts";

/** Canonical driver document states (Phase 4F.6). */
export type DriverDocumentState =
  | "documents_missing"
  | "documents_uploaded"
  | "documents_pending_review"
  | "documents_rejected"
  | "documents_expired"
  | "documents_approved";

export type DocumentRowSnapshot = {
  document_type: string;
  status: string | null;
  expiry_date?: string | null;
  rejection_reason?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
  /** When false, row is superseded history — must not beat the current logical doc. */
  is_current?: boolean | null;
  /** Vehicle-scoped docs must match the driver's current vehicle. */
  vehicle_id?: string | null;
};

export type RequiredDocumentRule = {
  slug: string;
  expiry_required: boolean;
  /** When false, missing is OK but an expired current row still blocks. */
  mandatory?: boolean;
};

export type DriverDocumentEligibilityResult = {
  allowed: boolean;
  document_state: DriverDocumentState;
  missing_documents: string[];
  expired_documents: string[];
  rejected_documents: string[];
  resubmission_documents: string[];
  pending_documents: string[];
  blocked_reasons: DriverBlockedReason[];
  message: string;
  service_area_id?: string | null;
  service_area_name?: string | null;
  code?: string | null;
};

const PENDING_STATUSES = new Set(["pending", "uploaded", "submitted"]);
const REJECTED_STATUSES = new Set(["rejected", "declined"]);
const RESUBMISSION_STATUSES = new Set([
  "resubmission_required",
  "resubmit_required",
  "requires_resubmission",
]);

function normalizeDocumentStatus(status: string | null | undefined): string {
  return String(status ?? "").toLowerCase().trim();
}

function isRejectedStatus(status: string): boolean {
  return REJECTED_STATUSES.has(status);
}

function isResubmissionStatus(status: string): boolean {
  return RESUBMISSION_STATUSES.has(status);
}

/** Expired when expiry_date < today in Europe/London (valid through end of expiry day). */
function isExpired(expiryDate: string | null | undefined, now: Date): boolean {
  return isDocumentExpiredLondon(expiryDate, now);
}

/**
 * Match SQL get_driver_document_eligibility current-row preference.
 * MK0006 flash: superseded expired rows shared updated_at with the current
 * approved row after vehicle stamp — ranking by updated_at alone picked the
 * expired history row → push-gate revoked ineligible_before_push:documents_expired
 * ~3s after realtime showed the offer card.
 */
export function pickBestDocumentForSlug(
  documents: DocumentRowSnapshot[],
  slug: string,
  now: Date = new Date(),
  currentVehicleId?: string | null,
): DocumentRowSnapshot | undefined {
  const candidates = documents.filter((doc) => {
    if (doc.document_type !== slug) return false;
    if (currentVehicleId == null) return true;
    // Prefer docs on the current vehicle; allow null vehicle_id only as
    // transitional onboarding rows (stamped by submit / reconcile).
    if (doc.vehicle_id == null) return true;
    return doc.vehicle_id === currentVehicleId;
  });
  if (candidates.length === 0) return undefined;

  const rank = (doc: DocumentRowSnapshot): [number, number, number, number, number, number] => {
    const status = normalizeDocumentStatus(doc.status);
    // Prefer explicit current rows; unknown is_current (legacy callers) stays mid.
    const currentRank =
      doc.is_current === true ? 0 : doc.is_current === false ? 2 : 1;
    const vehicleRank =
      currentVehicleId != null && doc.vehicle_id === currentVehicleId
        ? 0
        : doc.vehicle_id == null
          ? 1
          : 2;
    const approvedRank = status === "approved" ? 0 : 1;
    const expiredRank = isExpired(doc.expiry_date, now) ? 1 : 0;
    const expiryDay = parseExpiryCalendarDate(doc.expiry_date ?? "") ?? "";
    // Later expiry wins when timestamps tie (current valid vs superseded expired).
    const expiryRank = expiryDay ? -Date.parse(`${expiryDay}T12:00:00Z`) : 0;
    const updatedMs = doc.updated_at
      ? new Date(doc.updated_at).getTime()
      : doc.created_at
        ? new Date(doc.created_at).getTime()
        : 0;
    return [vehicleRank, currentRank, approvedRank, expiredRank, expiryRank, -updatedMs];
  };

  return [...candidates].sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) {
      if (ra[i] !== rb[i]) return ra[i]! - rb[i]!;
    }
    return 0;
  })[0];
}

/** Pure evaluator â mirrors `get_driver_document_eligibility` classification. */
export function evaluateDriverDocumentStateFromSnapshot(args: {
  requiredSlugs?: string[];
  requiredRules?: RequiredDocumentRule[];
  documents: DocumentRowSnapshot[];
  now?: Date;
  serviceAreaId?: string | null;
  serviceAreaName?: string | null;
  /** Single-vehicle SSOT — vehicle-scoped docs ranked against this id only. */
  currentVehicleId?: string | null;
}): DriverDocumentEligibilityResult {
  const now = args.now ?? new Date();
  const requiredRules: RequiredDocumentRule[] = args.requiredRules
    ?? (args.requiredSlugs ?? []).map((slug) => ({ slug, expiry_required: true }));

  const missing_documents: string[] = [];
  const expired_documents: string[] = [];
  const rejected_documents: string[] = [];
  const resubmission_documents: string[] = [];
  const pending_documents: string[] = [];
  let approvedValidCount = 0;

  const mandatoryRules = requiredRules.filter((r) => r.mandatory !== false);

  for (const rule of mandatoryRules) {
    const slug = rule.slug;
    const doc = pickBestDocumentForSlug(
      args.documents,
      slug,
      now,
      args.currentVehicleId,
    );
    if (!doc) {
      missing_documents.push(slug);
      continue;
    }

    const status = normalizeDocumentStatus(doc.status);
    if (isRejectedStatus(status)) {
      rejected_documents.push(slug);
      continue;
    }

    if (isResubmissionStatus(status)) {
      resubmission_documents.push(slug);
      continue;
    }

    if (rule.expiry_required && (doc.expiry_date == null || isExpired(doc.expiry_date, now))) {
      expired_documents.push(slug);
      continue;
    }

    if (PENDING_STATUSES.has(status)) {
      pending_documents.push(slug);
      continue;
    }

    if (status === "approved") {
      approvedValidCount++;
      continue;
    }

    pending_documents.push(slug);
  }

  // Optional documents never independently block Go Online (any status).
  // Expiry remains enforced at upload when expiry_required is configured.

  const allRequiredApproved = (
      mandatoryRules.length === 0
      || approvedValidCount === mandatoryRules.length
    )
    && missing_documents.length === 0
    && rejected_documents.length === 0
    && resubmission_documents.length === 0
    && expired_documents.length === 0
    && pending_documents.length === 0;

  let document_state: DriverDocumentState;
  let blocked_reasons: DriverBlockedReason[] = [];
  let message: string;

  const saLabel = args.serviceAreaName ?? "your assigned service area";
  let code: string | null = null;

  if (allRequiredApproved) {
    document_state = "documents_approved";
    message = "";
  } else if (rejected_documents.length > 0) {
    document_state = "documents_rejected";
    blocked_reasons = [DRIVER_BLOCKED_REASON.DOCUMENTS_REJECTED];
    code = DRIVER_BLOCKED_REASON.DOCUMENTS_REJECTED;
    message = `Rejected documents for ${saLabel}: ${rejected_documents.join(", ")}`;
  } else if (resubmission_documents.length > 0) {
    document_state = "documents_rejected";
    blocked_reasons = [DRIVER_BLOCKED_REASON.DOCUMENTS_REJECTED];
    code = DRIVER_BLOCKED_REASON.DOCUMENTS_REJECTED;
    message = `Documents require resubmission for ${saLabel}: ${resubmission_documents.join(", ")}`;
  } else if (expired_documents.length > 0) {
    document_state = "documents_expired";
    blocked_reasons = [DRIVER_BLOCKED_REASON.DOCUMENTS_EXPIRED];
    code = DRIVER_BLOCKED_REASON.DOCUMENTS_EXPIRED;
    message = `Expired documents for ${saLabel}: ${expired_documents.join(", ")}`;
  } else if (missing_documents.length > 0) {
    document_state = "documents_missing";
    blocked_reasons = [DRIVER_BLOCKED_REASON.DOCUMENTS_MISSING];
    code = DRIVER_BLOCKED_REASON.DOCUMENTS_MISSING;
    message = `Missing documents for ${saLabel}: ${missing_documents.join(", ")}`;
  } else if (pending_documents.length > 0) {
    document_state = "documents_pending_review";
    blocked_reasons = [DRIVER_BLOCKED_REASON.DOCUMENTS_PENDING_REVIEW];
    code = DRIVER_BLOCKED_REASON.DOCUMENTS_PENDING_REVIEW;
    message = `Documents pending review for ${saLabel}: ${pending_documents.join(", ")}`;
  } else {
    document_state = "documents_uploaded";
    blocked_reasons = [DRIVER_BLOCKED_REASON.DOCUMENTS_PENDING_REVIEW];
    code = DRIVER_BLOCKED_REASON.DOCUMENTS_PENDING_REVIEW;
    message = `Your documents are being reviewed for ${saLabel}.`;
  }

  return {
    allowed: allRequiredApproved,
    document_state,
    missing_documents,
    expired_documents,
    rejected_documents,
    resubmission_documents,
    pending_documents,
    blocked_reasons,
    message,
    service_area_id: args.serviceAreaId ?? null,
    service_area_name: args.serviceAreaName ?? null,
    code,
  };
}

export function documentStateToBlockedReasons(
  result: DriverDocumentEligibilityResult,
): DriverBlockedReason[] {
  return result.blocked_reasons.length
    ? [...result.blocked_reasons]
    : [DRIVER_BLOCKED_REASON.DOCUMENTS_PENDING_REVIEW];
}

type AssignedServiceArea = {
  service_area_id: string | null;
  service_area_name: string | null;
};

async function loadAssignedServiceArea(
  service: SupabaseClient,
  driverId: string,
): Promise<AssignedServiceArea> {
  const { data } = await service
    .from("drivers")
    .select("service_area_id, service_areas(name)")
    .eq("id", driverId)
    .maybeSingle();

  const joined = data?.service_areas as { name?: string } | { name?: string }[] | null;
  const name = Array.isArray(joined) ? joined[0]?.name : joined?.name;
  return {
    service_area_id: (data?.service_area_id as string | null) ?? null,
    service_area_name: name ?? null,
  };
}

/**
 * Required docs for drivers.service_area_id only.
 * No global fallback. No union across driver_service_areas.
 */
async function loadRequiredDocumentRulesForAssignedServiceArea(
  service: SupabaseClient,
  serviceAreaId: string,
): Promise<{ rulesConfigured: boolean; requiredRules: RequiredDocumentRule[] }> {
  const { data: allRules } = await service
    .from("service_area_document_rules")
    .select("doc_type_id, mandatory, expiry_required, display_in_driver_app, is_active")
    .eq("service_area_id", serviceAreaId);

  // Configured = any rule rows exist (disabled rules mean not required).
  const rulesConfigured = (allRules ?? []).length > 0;
  if (!rulesConfigured) {
    return { rulesConfigured: false, requiredRules: [] };
  }

  const activeVisible = (allRules ?? []).filter(
    (r) => r.is_active === true && r.display_in_driver_app !== false,
  );
  const eligibilityRules = activeVisible.filter(
    (r) => r.mandatory === true || r.expiry_required === true,
  );
  if (eligibilityRules.length === 0) {
    return { rulesConfigured: true, requiredRules: [] };
  }

  const typeIds = eligibilityRules.map((r) => r.doc_type_id).filter(Boolean);
  const { data: types } = await service
    .from("document_types")
    .select("id, slug")
    .in("id", typeIds)
    .eq("is_active", true);

  const typeById = new Map((types ?? []).map((t) => [t.id as string, t.slug as string]));
  const requiredRules: RequiredDocumentRule[] = [];
  for (const rule of eligibilityRules) {
    const slug = typeById.get(rule.doc_type_id as string);
    if (!slug) continue;
    requiredRules.push({
      slug,
      expiry_required: rule.expiry_required !== false,
      mandatory: rule.mandatory !== false,
    });
  }

  return { rulesConfigured: true, requiredRules };
}

export async function evaluateDriverDocumentState(
  service: SupabaseClient,
  driverId: string,
): Promise<DriverDocumentEligibilityResult> {
  const assigned = await loadAssignedServiceArea(service, driverId);

  if (!assigned.service_area_id) {
    return {
      allowed: false,
      document_state: "documents_missing",
      missing_documents: [],
      expired_documents: [],
      rejected_documents: [],
      resubmission_documents: [],
      pending_documents: [],
      blocked_reasons: [DRIVER_BLOCKED_REASON.DRIVER_SERVICE_AREA_NOT_ASSIGNED],
      message: "Driver has no assigned service area. Assign a service area before going online.",
      service_area_id: null,
      service_area_name: null,
      code: DRIVER_BLOCKED_REASON.DRIVER_SERVICE_AREA_NOT_ASSIGNED,
    };
  }

  const { rulesConfigured, requiredRules } =
    await loadRequiredDocumentRulesForAssignedServiceArea(service, assigned.service_area_id);

  if (!rulesConfigured) {
    return {
      allowed: false,
      document_state: "documents_missing",
      missing_documents: [],
      expired_documents: [],
      rejected_documents: [],
      resubmission_documents: [],
      pending_documents: [],
      blocked_reasons: [DRIVER_BLOCKED_REASON.SERVICE_AREA_DOCUMENT_RULES_NOT_CONFIGURED],
      message: `Document rules are not configured for service area ${
        assigned.service_area_name ?? assigned.service_area_id
      }.`,
      service_area_id: assigned.service_area_id,
      service_area_name: assigned.service_area_name,
      code: DRIVER_BLOCKED_REASON.SERVICE_AREA_DOCUMENT_RULES_NOT_CONFIGURED,
    };
  }

  const { data: currentVehicleRow } = await service.rpc(
    "resolve_current_vehicle_id",
    { p_driver_id: driverId },
  );
  const currentVehicleId =
    typeof currentVehicleRow === "string" && currentVehicleRow.length > 0
      ? currentVehicleRow
      : null;

  const { data: documents } = await service
    .from("documents")
    .select(
      "document_type, status, expiry_date, rejection_reason, created_at, updated_at, is_current, vehicle_id",
    )
    .eq("driver_id", driverId);

  return evaluateDriverDocumentStateFromSnapshot({
    requiredRules,
    documents: documents ?? [],
    serviceAreaId: assigned.service_area_id,
    serviceAreaName: assigned.service_area_name,
    currentVehicleId,
  });
}
