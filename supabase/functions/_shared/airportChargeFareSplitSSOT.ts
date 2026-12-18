/**
 * Airport charge fare split — SSOT.
 *
 * Airport is customer-payable and non-commissionable pass-through.
 * The amount comes from the consumed server fare quote (route / airport
 * pricing). The commission rate comes from the active wave/tier helper.
 * Neither is a constant here.
 *
 * Payment-first booking (CTAP + finalize_paid_booking_session) must stamp
 * airport_charge_pence + commissionable_fare_pence from the consumed
 * server_fare_quotes row before the trip is dispatchable. Fire-and-forget
 * enrich must never overwrite a valid authoritative airport with 0.
 *
 * Before: commissionable = folded payable (ride + airport), rate applied to that total.
 * After:  commissionable = customer payable − airport − other non-commissionable − scheduled_booking_fee
 *         driver_net = commissionable − commission + airport + other pass-through
 *         (Scheduled booking fee is platform-retained: customer pays it; it is NOT added to driver_net.)
 *
 * Does not write ledgers, capture, or completed-trip money.
 *
 * global_offer (MK-007): the promotion is ONECAB-funded from commission
 * (tripSettlement.ts / canonicalSettlementSSOT.ts) and NEVER reduces the driver's
 * entitlement: the customer payable is lower, but the commission base stays the
 * PRE-promotion ride, so the driver keeps ride x (1 - commission) + airport. Every helper here that
 * derives a commissionable base takes `lockedPromotionPence` and adds it back to the
 * payable before the airport is carved out. Voucher / unknown sources pass 0.
 *
 * Scheduled booking fee: ONECAB retains it — in customer payable; out of commissionable;
 * out of driver_net (unlike airport pass-through).
 */

import { resolveLockedPromotionPence, type TripSettlementTripRow } from "./tripSettlement.ts";

export type WaveCommissionRate = {
  /** Already resolved by resolveWaveCommission / resolve_wave_commission_percent. */
  effectivePercent: number;
};

export type RouteExtraItem = {
  type: "airport";
  label: string;
  amount_pence: number;
};

export type FareSplit = {
  airport_charge_pence: number;
  commissionable_fare_pence: number;
};

export type DriverNetSplit = {
  commissionablePence: number;
  commissionPence: number;
  driverNetPence: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function positiveInt(value: unknown): number | null {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return Math.round(n);
}

/**
 * ONECAB-funded promotion locked on the trip (`global_offer` or `personal_voucher`;
 * 0 for negotiated / unknown). Single resolver: tripSettlement.resolveLockedPromotionPence.
 */
export function resolveGlobalOfferPromotionPence(
  trip: TripSettlementTripRow | Record<string, unknown> | null | undefined,
): number {
  if (!trip || typeof trip !== "object") return 0;
  return resolveLockedPromotionPence(trip as TripSettlementTripRow);
}

/** Commission base fed to the split: payable + ONECAB-funded promotion (pre-promotion customer total). */
export function prePromotionCustomerPence(payablePence: number, lockedPromotionPence?: number | null): number {
  const payable = Math.max(0, Math.round(Number(payablePence) || 0));
  if (payable <= 0) return payable;
  return payable + Math.max(0, Math.round(Number(lockedPromotionPence) || 0));
}

/** Named major fields on the quote (`tripFare`, `airportCharge`) are pounds. */
function majorToPence(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n * 100);
}

export function resolveQuoteAirportChargePence(
  source: Record<string, unknown> | null | undefined,
): number {
  const row = asRecord(source);
  if (!row) return 0;
  const explicit = positiveInt(row.airport_charge_pence ?? row.airportChargePence);
  if (explicit != null) return explicit;
  const major = majorToPence(row.airportCharge ?? row.airport_charge);
  if (major > 0) return major;
  const pickup = Number(row.airport_pickup_fee ?? row.airportPickupFee ?? 0);
  const dropoff = Number(row.airport_dropoff_fee ?? row.airportDropoffFee ?? 0);
  if ((pickup > 0 || dropoff > 0) && Number.isFinite(pickup) && Number.isFinite(dropoff)) {
    return Math.round((pickup + dropoff) * 100);
  }
  return 0;
}

export function resolveQuoteRideFarePence(
  source: Record<string, unknown> | null | undefined,
): number {
  const row = asRecord(source);
  if (!row) return 0;
  const explicit = positiveInt(row.trip_fare_pence ?? row.tripFarePence);
  if (explicit != null) return explicit;
  return majorToPence(row.tripFare ?? row.trip_fare);
}

export function resolveQuoteFinalFarePence(
  source: Record<string, unknown> | null | undefined,
): number {
  const row = asRecord(source);
  if (!row) return 0;
  const explicit = positiveInt(
    row.final_fare_pence ?? row.total_fare_pence ?? row.finalFarePence ?? row.totalFarePence,
  );
  if (explicit != null) return explicit;
  return majorToPence(row.finalFare ?? row.totalFare ?? row.final_fare ?? row.total_fare);
}

/**
 * Column wins when already persisted. Otherwise the quote breakdown.
 * Never invents an airport amount.
 */
export function resolvePersistedAirportChargePence(trip: {
  airport_charge_pence?: number | null;
  fare_breakdown?: unknown;
  fare_snapshot_json?: unknown;
}): number {
  const column = positiveInt(trip.airport_charge_pence);
  if (column != null) return column;
  return resolveQuoteAirportChargePence(asRecord(trip.fare_breakdown))
    || resolveQuoteAirportChargePence(asRecord(trip.fare_snapshot_json));
}

/**
 * Persist split from the quote. Payable stays the customer total (caller does not change it).
 * Returns null when the quote has no ride/airport split to persist.
 */
export function resolveQuoteScheduledBookingFeePence(
  source: Record<string, unknown> | null | undefined,
): number {
  const row = asRecord(source);
  if (!row) return 0;
  const explicit = positiveInt(
    row.scheduled_booking_fee_pence ?? row.scheduledBookingFeePence,
  );
  if (explicit != null) return explicit;
  return majorToPence(row.scheduledBookingFee ?? row.scheduled_booking_fee);
}

export function bookingFareSplitFromQuote(input: {
  payablePence: number;
  fareBreakdown: Record<string, unknown> | null | undefined;
  /**
   * ONECAB-funded global_offer amount (offer_discount_pence). It is NOT a reason to shrink
   * commissionable: the promotion comes out of ONECAB commission, never the driver.
   */
  lockedPromotionPence?: number;
}): FareSplit | null {
  const breakdown = asRecord(input.fareBreakdown);
  if (!breakdown) return null;
  const hasAirport = "airportCharge" in breakdown
    || "airport_charge" in breakdown
    || "airport_charge_pence" in breakdown
    || "airportChargePence" in breakdown;
  const hasRide = "tripFare" in breakdown
    || "trip_fare" in breakdown
    || "trip_fare_pence" in breakdown
    || "tripFarePence" in breakdown;
  if (!hasAirport && !hasRide) return null;

  const airport = resolveQuoteAirportChargePence(breakdown);
  const ride = resolveQuoteRideFarePence(breakdown);
  const scheduledFee = resolveQuoteScheduledBookingFeePence(breakdown);
  const payable = Math.max(0, Math.round(Number(input.payablePence) || 0));
  // The quote ride fare is only a commission base while the customer total BEFORE any
  // ONECAB-funded promotion covers it. A global_offer discount is absorbed by ONECAB
  // commission, so payable + promotion is compared (MK-007: the promoted payable plus the
  // promotion covers ride + airport => commissionable stays the quote ride). When it still undershoots ride + airport
  // (e.g. committed 480 beside a quote ride of 500, or a voucher-discounted payable),
  // commissionable follows the pre-promotion total − airport − scheduled fee so it can never
  // exceed what the customer actually pays plus the ONECAB-funded promotion, and the
  // platform-retained scheduled fee never enters the commission base.
  const preGross = prePromotionCustomerPence(payable, input.lockedPromotionPence);
  const rideCoveredByPayable = ride > 0
    && (payable <= 0 || preGross >= ride + airport + scheduledFee);
  const commissionable = rideCoveredByPayable
    ? ride
    : Math.max(0, preGross - airport - scheduledFee);
  return {
    airport_charge_pence: airport,
    commissionable_fare_pence: commissionable,
  };
}

/** Rate is whatever the active wave/tier helper already resolved. No default rate. */
export function commissionPercentFromActiveWave(wave: WaveCommissionRate): number {
  const pct = Number(wave?.effectivePercent);
  if (!Number.isFinite(pct) || pct < 0) return 0;
  return Math.min(100, pct);
}

/**
 * commissionable = gross − airport − other_non_commissionable − scheduled_booking_fee
 * driver_net = commissionable − commission + airport + other pass-through
 * Scheduled booking fee is platform-retained (not added to driver_net).
 */
export function driverNetFromCustomerTotal(input: {
  customerPence: number;
  airportPence: number;
  otherPassThroughPence?: number;
  /** Platform-retained Scheduled booking fee — excluded from commissionable and driver_net. */
  scheduledBookingFeePence?: number;
  commissionPercent: number;
}): DriverNetSplit {
  const customer = Math.max(0, Math.round(Number(input.customerPence) || 0));
  const airport = Math.max(0, Math.round(Number(input.airportPence) || 0));
  const other = Math.max(0, Math.round(Number(input.otherPassThroughPence) || 0));
  const scheduledFee = Math.max(0, Math.round(Number(input.scheduledBookingFeePence) || 0));
  const pct = Math.min(100, Math.max(0, Number(input.commissionPercent) || 0));
  const commissionablePence = Math.max(0, customer - airport - other - scheduledFee);
  const commissionPence = Math.round((commissionablePence * pct) / 100);
  const driverNetPence = Math.max(0, commissionablePence - commissionPence) + airport + other;
  return { commissionablePence, commissionPence, driverNetPence };
}

export function buildAirportRouteExtraItems(airportPence: number): RouteExtraItem[] {
  const amount = Math.max(0, Math.round(Number(airportPence) || 0));
  if (amount <= 0) return [];
  return [{ type: "airport", label: "Airport", amount_pence: amount }];
}

/**
 * True when the locked customer payable already contains the airport charge.
 * A ride-only payable plus a separate airport column is not "already included".
 *
 * `extraAlreadyInPayablePence` is a later change already folded into the locked
 * payable (modification, or waiting only when the caller has proved it is inside).
 * Do not pass a waiting column that completion still adds on top.
 */
export function airportAlreadyInsidePayable(input: {
  payablePence: number;
  airportPence: number;
  commissionableFarePence?: number | null;
  quoteRideFarePence?: number | null;
  quoteFinalFarePence?: number | null;
  extraAlreadyInPayablePence?: number | null;
}): boolean {
  const payable = Math.max(0, Math.round(Number(input.payablePence) || 0));
  const airport = Math.max(0, Math.round(Number(input.airportPence) || 0));
  if (airport <= 0 || payable <= 0) return false;
  const extras = Math.max(0, Math.round(Number(input.extraAlreadyInPayablePence) || 0));

  const commissionable = Math.max(0, Math.round(Number(input.commissionableFarePence) || 0));
  if (commissionable > 0 && payable === commissionable + airport + extras) return true;

  const ride = Math.max(0, Math.round(Number(input.quoteRideFarePence) || 0));
  if (ride > 0 && payable === ride + airport + extras) return true;

  const quotedFinal = Math.max(0, Math.round(Number(input.quoteFinalFarePence) || 0));
  return ride > 0 && quotedFinal === ride + airport && payable === quotedFinal + extras;
}

export type FareEnrichDispatchDecision = {
  allowDispatch: boolean;
  /** Existing auto-dispatch lock. Does not cancel the trip or touch payments. */
  holdBroadcast: boolean;
  reason: "airport_absent" | "airport_persisted" | "airport_persist_failed";
};

/**
 * Airport or route pass-through > 0 requires a confirmed column write before
 * offer insert. A zero quote keeps today's fail-open dispatch.
 */
export function decideDispatchAfterFareEnrich(input: {
  quoteAirportPence: number;
  persistedAirportPence: number | null;
  updateFailed: boolean;
}): FareEnrichDispatchDecision {
  const required = Math.max(0, Math.round(Number(input.quoteAirportPence) || 0));
  if (required <= 0) {
    return { allowDispatch: true, holdBroadcast: false, reason: "airport_absent" };
  }
  const persisted = input.persistedAirportPence == null
    ? null
    : Math.round(Number(input.persistedAirportPence));
  if (!input.updateFailed && persisted === required) {
    return { allowDispatch: true, holdBroadcast: false, reason: "airport_persisted" };
  }
  return { allowDispatch: false, holdBroadcast: true, reason: "airport_persist_failed" };
}

/** Consumed server_fare_quotes row (payment-first authority). */
export type ServerFareQuoteAirportAuthority = {
  id: string;
  user_id: string;
  vehicle_type_id: string;
  service_area_id: string;
  route_key?: string | null;
  gross_fare_pence: number;
  airport_charge_pence: number;
  pricing_evidence?: Record<string, unknown> | null;
  pricing_mode?: string | null;
  fare_source?: string | null;
};

export type AuthoritativeAirportSplitOk = {
  ok: true;
  airportChargePence: number;
  commissionableFarePence: number;
  /** Shape accepted by bookingFareSplitFromQuote / Driver snapshot. */
  fareBreakdown: Record<string, unknown>;
  serverFareQuoteId: string;
  requiresAirportPersist: boolean;
};

export type AuthoritativeAirportSplitErr = {
  ok: false;
  code:
    | "QUOTE_MISSING"
    | "QUOTE_MISMATCH"
    | "SPLIT_INCONSISTENT"
    | "AIRPORT_REQUIRED_UNRESOLVED";
  note: string;
  quoteAirportPence: number;
};

export type AuthoritativeAirportSplitResult =
  | AuthoritativeAirportSplitOk
  | AuthoritativeAirportSplitErr;

const PAYABLE_GROSS_TOLERANCE_PENCE = 1;

/**
 * Build the fare-breakdown object used by bookingFareSplitFromQuote from the
 * consumed server fare quote. Amounts are never invented — only projected.
 */
export function buildFareBreakdownFromServerFareQuote(
  quote: ServerFareQuoteAirportAuthority,
): Record<string, unknown> {
  const airportPence = Math.max(0, Math.round(Number(quote.airport_charge_pence) || 0));
  const grossPence = Math.max(0, Math.round(Number(quote.gross_fare_pence) || 0));
  const evidence = asRecord(quote.pricing_evidence) ?? {};
  const scheduledFeePence = resolveQuoteScheduledBookingFeePence(evidence);
  const evidenceTrip = resolveQuoteRideFarePence(evidence);
  const tripFarePence = evidenceTrip > 0
    ? evidenceTrip
    : Math.max(0, grossPence - airportPence - scheduledFeePence);
  return {
    airportCharge: airportPence / 100,
    airport_charge: airportPence / 100,
    airport_charge_pence: airportPence,
    tripFare: tripFarePence / 100,
    trip_fare: tripFarePence / 100,
    trip_fare_pence: tripFarePence,
    scheduledBookingFee: scheduledFeePence / 100,
    scheduled_booking_fee: scheduledFeePence / 100,
    scheduled_booking_fee_pence: scheduledFeePence,
    scheduledBookingFeePence: scheduledFeePence,
    finalFare: grossPence / 100,
    totalFare: grossPence / 100,
    final_fare_pence: grossPence,
    gross_fare_pence: grossPence,
    pricing_mode: quote.pricing_mode ?? evidence.pricing_mode ?? null,
    fare_source: quote.fare_source ?? null,
    server_fare_quote_id: quote.id,
    matched_route_id: evidence.matched_route_id ?? null,
    zone_applied: evidence.zone_applied ?? null,
  };
}

/**
 * Validate the consumed server fare quote against the booking attempt and
 * resolve the airport / commissionable split. Never trusts client airport
 * amounts — only the server_fare_quotes row (+ its pricing_evidence).
 */
export function resolveAuthoritativeAirportSplitFromServerFareQuote(input: {
  quote: ServerFareQuoteAirportAuthority | null | undefined;
  userId: string;
  customerUserId?: string | null;
  vehicleTypeId: string;
  serviceAreaId: string;
  payablePence: number;
  routeKey?: string | null;
  /** global_offer promotion (offer_discount_pence) already locked for this booking. */
  lockedPromotionPence?: number;
}): AuthoritativeAirportSplitResult {
  const quote = input.quote;
  if (!quote?.id) {
    return {
      ok: false,
      code: "QUOTE_MISSING",
      note: "consumed_server_fare_quote_missing",
      quoteAirportPence: 0,
    };
  }

  const quoteAirport = Math.max(0, Math.round(Number(quote.airport_charge_pence) || 0));
  const owner = String(quote.user_id ?? "").trim();
  const expectedUser = String(input.userId ?? "").trim()
    || String(input.customerUserId ?? "").trim();
  if (!owner || !expectedUser || owner !== expectedUser) {
    return {
      ok: false,
      code: "QUOTE_MISMATCH",
      note: "server_fare_quote_user_mismatch",
      quoteAirportPence: quoteAirport,
    };
  }
  if (String(quote.vehicle_type_id ?? "") !== String(input.vehicleTypeId ?? "")) {
    return {
      ok: false,
      code: "QUOTE_MISMATCH",
      note: "server_fare_quote_vehicle_mismatch",
      quoteAirportPence: quoteAirport,
    };
  }
  if (String(quote.service_area_id ?? "") !== String(input.serviceAreaId ?? "")) {
    return {
      ok: false,
      code: "QUOTE_MISMATCH",
      note: "server_fare_quote_service_area_mismatch",
      quoteAirportPence: quoteAirport,
    };
  }
  const expectedRoute = String(input.routeKey ?? "").trim();
  const quoteRoute = String(quote.route_key ?? "").trim();
  if (expectedRoute && quoteRoute && expectedRoute !== quoteRoute) {
    return {
      ok: false,
      code: "QUOTE_MISMATCH",
      note: "server_fare_quote_route_mismatch",
      quoteAirportPence: quoteAirport,
    };
  }

  const payable = Math.max(0, Math.round(Number(input.payablePence) || 0));
  const gross = Math.max(0, Math.round(Number(quote.gross_fare_pence) || 0));
  if (payable > 0 && gross > 0 && Math.abs(payable - gross) > PAYABLE_GROSS_TOLERANCE_PENCE) {
    // Discounted payable may be below gross; airport must still fit inside payable.
    if (quoteAirport > payable) {
      return {
        ok: false,
        code: "SPLIT_INCONSISTENT",
        note: "airport_exceeds_payable",
        quoteAirportPence: quoteAirport,
      };
    }
  }

  const breakdown = buildFareBreakdownFromServerFareQuote(quote);
  const split = bookingFareSplitFromQuote({
    payablePence: payable > 0 ? payable : gross,
    fareBreakdown: breakdown,
    lockedPromotionPence: payable > 0 ? input.lockedPromotionPence : 0,
  });
  if (!split) {
    return {
      ok: false,
      code: quoteAirport > 0 ? "AIRPORT_REQUIRED_UNRESOLVED" : "SPLIT_INCONSISTENT",
      note: "booking_fare_split_from_quote_failed",
      quoteAirportPence: quoteAirport,
    };
  }
  if (quoteAirport > 0 && split.airport_charge_pence !== quoteAirport) {
    return {
      ok: false,
      code: "SPLIT_INCONSISTENT",
      note: "airport_split_mismatch",
      quoteAirportPence: quoteAirport,
    };
  }

  return {
    ok: true,
    airportChargePence: split.airport_charge_pence,
    commissionableFarePence: split.commissionable_fare_pence,
    fareBreakdown: breakdown,
    serverFareQuoteId: quote.id,
    requiresAirportPersist: split.airport_charge_pence > 0,
  };
}

/**
 * Apply an authoritative airport split onto a trip insert/update payload.
 * Sets fare_breakdown + snapshot airport fields via existing split helpers.
 */
export function applyAuthoritativeAirportSplitToTripData(
  tripData: Record<string, unknown>,
  split: AuthoritativeAirportSplitOk,
): void {
  tripData.airport_charge_pence = split.airportChargePence;
  tripData.commissionable_fare_pence = split.commissionableFarePence;
  const scheduledFeePence = resolveQuoteScheduledBookingFeePence(split.fareBreakdown);
  // Immutable booking snapshot — convert/rematch must not requote or double-add.
  tripData.scheduled_booking_fee_pence = scheduledFeePence;
  tripData.fare_breakdown = {
    ...(asRecord(tripData.fare_breakdown) ?? {}),
    ...split.fareBreakdown,
  };
  const snap = asRecord(tripData.fare_snapshot_json) ?? {};
  snap.airport_charge_pence = split.airportChargePence;
  snap.commissionable_fare_pence = split.commissionableFarePence;
  snap.scheduled_booking_fee_pence = scheduledFeePence;
  snap.server_fare_quote_id = split.serverFareQuoteId;
  tripData.fare_snapshot_json = snap;
}

/**
 * Post-commit enrich must not clobber a valid stamped airport with 0 / null /
 * a newly calculated different amount. Returns the airport pence that should
 * remain authoritative for the patch + dispatch decision.
 */
export function resolveAirportPenceForPostCommitEnrich(input: {
  existingAirportChargePence: number | null | undefined;
  recalculatedAirportPence: number | null | undefined;
  authoritativeQuoteAirportPence: number | null | undefined;
}): {
  airportPenceForPatch: number;
  preserveExisting: boolean;
  quoteAirportPenceForDispatchGate: number;
} {
  const existing = Math.max(0, Math.round(Number(input.existingAirportChargePence) || 0));
  const recalculated = Math.max(0, Math.round(Number(input.recalculatedAirportPence) || 0));
  const authoritative = Math.max(
    0,
    Math.round(Number(input.authoritativeQuoteAirportPence) || 0),
  );

  if (existing > 0) {
    return {
      airportPenceForPatch: existing,
      preserveExisting: true,
      quoteAirportPenceForDispatchGate: Math.max(existing, authoritative),
    };
  }
  if (authoritative > 0) {
    return {
      airportPenceForPatch: authoritative,
      preserveExisting: false,
      quoteAirportPenceForDispatchGate: authoritative,
    };
  }
  return {
    airportPenceForPatch: recalculated,
    preserveExisting: false,
    quoteAirportPenceForDispatchGate: recalculated,
  };
}

function annotatePresetNets(
  presets: unknown,
  airportPence: number,
  otherPassThroughPence: number,
  commissionPercent: number,
): unknown {
  if (!Array.isArray(presets)) return presets;
  return presets.map((item) => {
    if (!item || typeof item !== "object") return item;
    const row = item as Record<string, unknown>;
    const gross = Number(row.grossFarePence ?? row.gross_fare_pence ?? 0);
    if (!Number.isFinite(gross) || gross <= 0) return item;
    const split = driverNetFromCustomerTotal({
      customerPence: Math.round(gross),
      airportPence,
      otherPassThroughPence,
      commissionPercent,
    });
    return {
      ...row,
      driverNetPence: split.driverNetPence,
      driver_net_pence: split.driverNetPence,
      driver_net_fare_pence: split.driverNetPence,
      platform_commission_pence: split.commissionPence,
    };
  });
}

/**
 * Adds airport chip fields and recomputes server nets so airport is not commissioned.
 * Airport 0 leaves the snapshot and offered net untouched.
 */
export function stampOfferSnapshotAirportPassThrough(input: {
  snapshot: Record<string, unknown> | null | undefined;
  customerGrossPence: number;
  airportPence: number;
  otherPassThroughPence?: number;
  commissionPercent: number;
}): { snapshot: Record<string, unknown>; offeredDriverNetPence: number | null } {
  const base = input.snapshot ? { ...input.snapshot } : {};
  const airport = Math.max(0, Math.round(Number(input.airportPence) || 0));
  if (airport <= 0) {
    return { snapshot: base, offeredDriverNetPence: null };
  }

  const other = Math.max(0, Math.round(Number(input.otherPassThroughPence) || 0));
  const customer = Math.max(0, Math.round(Number(input.customerGrossPence) || 0));
  const split = driverNetFromCustomerTotal({
    customerPence: customer,
    airportPence: airport,
    otherPassThroughPence: other,
    commissionPercent: input.commissionPercent,
  });

  const extras = buildAirportRouteExtraItems(airport);
  const next: Record<string, unknown> = {
    ...base,
    airport_charge_pence: airport,
    airportChargePence: airport,
    route_extra_items: extras,
  };
  if (Array.isArray(base.preset_options)) {
    next.preset_options = annotatePresetNets(
      base.preset_options,
      airport,
      other,
      input.commissionPercent,
    );
  }

  // Wave net equal to the customer total is the existing display-net case.
  // Do not overwrite a trigger-stamped display net with the complete fare.
  if (customer <= 0 || split.driverNetPence !== customer) {
    next.driver_net_fare_pence = split.driverNetPence;
    next.driver_earnings_pence = split.driverNetPence;
    next.driver_net_preview_pence = split.driverNetPence;
    next.platform_commission_pence = split.commissionPence;
  }

  return { snapshot: next, offeredDriverNetPence: split.driverNetPence };
}

export type ExistingOfferForRestamp = {
  id: string;
  status: string;
  is_stacked?: boolean | null;
  expires_at: string | null;
  dispatch_wave: number | null;
  /** Already resolved by the offer's wave helper. Not a default rate. */
  effective_commission_percent: number | null;
  offer_snapshot: Record<string, unknown> | null;
  offered_driver_net_pence: number | null;
};

export type PendingOfferRestampUpdate = {
  id: string;
  offer_snapshot: Record<string, unknown>;
  offered_driver_net_pence: number;
  /** Filter only. Never written. */
  match_dispatch_wave: number | null;
};

/**
 * When auto-dispatch finds an existing pending offer, restamp its calculated
 * snapshot instead of creating another offer. Updates snapshot fields and
 * offered_driver_net_pence only. Does not notify, extend expiry, or revive
 * revoked/accepted/expired rows. Airport 0 leaves the offer unchanged.
 *
 * Rate is the offer's already-resolved wave percent, else the caller-supplied
 * wave helper. Never a baked-in rate.
 */
export function planExistingPendingOfferRestamp(input: {
  nowMs: number;
  payablePence: number;
  airportPence: number;
  otherPassThroughPence?: number;
  /** global_offer promotion: commission base is payable + promotion (never a driver deduction). */
  lockedPromotionPence?: number;
  offers: ExistingOfferForRestamp[];
  resolveWavePercent: (wave: number) => number;
  /** Live restamp must not invent a rate when the offer has none. */
  requireStoredCommissionPercent?: boolean;
}): {
  createOffer: false;
  notify: false;
  extendExpiry: false;
  updates: PendingOfferRestampUpdate[];
  skipped: Array<{ id: string; reason: string }>;
} {
  const airport = Math.max(0, Math.round(Number(input.airportPence) || 0));
  const payable = Math.max(0, Math.round(Number(input.payablePence) || 0));
  const other = Math.max(0, Math.round(Number(input.otherPassThroughPence) || 0));
  const updates: PendingOfferRestampUpdate[] = [];
  const skipped: Array<{ id: string; reason: string }> = [];

  if (airport <= 0) {
    return {
      createOffer: false,
      notify: false,
      extendExpiry: false,
      updates,
      skipped: input.offers.map((offer) => ({ id: offer.id, reason: "airport_absent" })),
    };
  }

  for (const offer of input.offers) {
    if (offer.status !== "pending") {
      skipped.push({ id: offer.id, reason: "not_pending" });
      continue;
    }
    if (offer.is_stacked === true) {
      skipped.push({ id: offer.id, reason: "stacked" });
      continue;
    }
    const expiresMs = offer.expires_at ? Date.parse(offer.expires_at) : Number.NaN;
    if (!Number.isFinite(expiresMs) || expiresMs <= input.nowMs) {
      skipped.push({ id: offer.id, reason: "expired" });
      continue;
    }

    const snapshot = offer.offer_snapshot ? { ...offer.offer_snapshot } : {};
    // Committed payable wins over a snapshot gross written from a stale breakdown
    // (MK-261113-004/005). Snapshot gross only when no payable was supplied.
    const customer = payable > 0
      ? prePromotionCustomerPence(payable, input.lockedPromotionPence)
      : Math.max(0, Math.round(Number(snapshot.baseFarePence) || 0));
    const storedRate = offer.effective_commission_percent;
    const hasStoredRate = storedRate != null && Number.isFinite(Number(storedRate));
    if (!hasStoredRate && input.requireStoredCommissionPercent) {
      skipped.push({ id: offer.id, reason: "rate_unresolved" });
      continue;
    }
    const commissionPercent = hasStoredRate
      ? commissionPercentFromActiveWave({ effectivePercent: Number(storedRate) })
      : commissionPercentFromActiveWave({
        effectivePercent: input.resolveWavePercent(
          Math.round(Number(offer.dispatch_wave) || 0) > 0
            ? Math.round(Number(offer.dispatch_wave))
            : 1,
        ),
      });

    const stamped = stampOfferSnapshotAirportPassThrough({
      snapshot,
      customerGrossPence: customer,
      airportPence: airport,
      otherPassThroughPence: other,
      commissionPercent,
    });
    if (stamped.offeredDriverNetPence == null) {
      skipped.push({ id: offer.id, reason: "no_net" });
      continue;
    }
    const already = offerSnapshotRepresentsAirport({
      snapshot,
      airportPence: airport,
      offeredDriverNetPence: offer.offered_driver_net_pence,
      expectedNetPence: stamped.offeredDriverNetPence,
    });
    if (already) {
      skipped.push({ id: offer.id, reason: "already_stamped" });
      continue;
    }
    if (!offerSnapshotRepresentsAirport({
      snapshot: stamped.snapshot,
      airportPence: airport,
      offeredDriverNetPence: stamped.offeredDriverNetPence,
      expectedNetPence: stamped.offeredDriverNetPence,
    })) {
      skipped.push({ id: offer.id, reason: "stamp_unrepresentable" });
      continue;
    }
    updates.push({
      id: offer.id,
      offer_snapshot: stamped.snapshot,
      offered_driver_net_pence: stamped.offeredDriverNetPence,
      match_dispatch_wave: offer.dispatch_wave,
    });
  }

  return {
    createOffer: false,
    notify: false,
    extendExpiry: false,
    updates,
    skipped,
  };
}

function offerSnapshotRepresentsAirport(input: {
  snapshot: Record<string, unknown>;
  airportPence: number;
  offeredDriverNetPence: number | null;
  expectedNetPence: number;
}): boolean {
  const extras = input.snapshot.route_extra_items;
  const chip = Array.isArray(extras)
    ? extras.find((item) => item && typeof item === "object" && (item as { type?: string }).type === "airport")
    : null;
  const chipAmount = chip && typeof chip === "object"
    ? Number((chip as { amount_pence?: unknown }).amount_pence)
    : Number.NaN;
  return input.offeredDriverNetPence === input.expectedNetPence
    && Number(input.snapshot.airport_charge_pence) === input.airportPence
    && chipAmount === input.airportPence;
}

export type PersistedAirportSplitAssessment =
  | {
    ok: true;
    reason: "airport_absent";
    airportPence: 0;
    payablePence: number;
  }
  | {
    ok: true;
    reason: "split_persisted";
    airportPence: number;
    payablePence: number;
    commissionablePence: number;
    otherPassThroughPence: number;
    /** ONECAB-funded global_offer promotion (0 when none). */
    lockedPromotionPence: number;
  }
  | {
    ok: false;
    reason: "airport_not_on_column" | "split_mismatch";
  };

function nonNegInt(value: unknown): number {
  const n = Math.round(Number(value) || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * A known airport charge is representable only when the column matches the
 * quote and the payable already includes that amount. Otherwise fail closed.
 */
export function assessPersistedAirportSplit(trip: {
  airport_charge_pence?: number | null;
  commissionable_fare_pence?: number | null;
  final_fare_pence?: number | null;
  final_customer_fare_pence?: number | null;
  other_pass_through_charges_pence?: number | null;
  fare_breakdown?: unknown;
  fare_snapshot_json?: unknown;
  /** global_offer evidence (tripSettlement.resolveLockedPromotionPence). */
  discount_source?: string | null;
  offer_discount_pence?: number | null;
  locked_offer_type?: string | null;
}): PersistedAirportSplitAssessment {
  const breakdown = asRecord(trip.fare_breakdown);
  const snapshot = asRecord(trip.fare_snapshot_json);
  const quoteAirport = resolveQuoteAirportChargePence(breakdown)
    || resolveQuoteAirportChargePence(snapshot);
  const columnAirport = positiveInt(trip.airport_charge_pence) ?? 0;
  const payable = nonNegInt(trip.final_customer_fare_pence) || nonNegInt(trip.final_fare_pence);
  if (quoteAirport <= 0 && columnAirport <= 0) {
    return { ok: true, reason: "airport_absent", airportPence: 0, payablePence: payable };
  }
  if (columnAirport <= 0 || (quoteAirport > 0 && columnAirport !== quoteAirport)) {
    return { ok: false, reason: "airport_not_on_column" };
  }
  const other = nonNegInt(trip.other_pass_through_charges_pence);
  const storedCommissionable = trip.commissionable_fare_pence == null
    ? null
    : Math.max(0, Math.round(Number(trip.commissionable_fare_pence) || 0));
  const quoteRide = resolveQuoteRideFarePence(breakdown) || resolveQuoteRideFarePence(snapshot);
  const quoteFinal = resolveQuoteFinalFarePence(breakdown) || resolveQuoteFinalFarePence(snapshot);
  // global_offer: the promotion is absorbed by ONECAB commission, so the persisted
  // commissionable (pre-promotion ride) + airport equals payable + promotion.
  const promotion = resolveGlobalOfferPromotionPence({
    discount_source: trip.discount_source,
    offer_discount_pence: trip.offer_discount_pence,
    locked_offer_type: trip.locked_offer_type,
    fare_snapshot_json: snapshot,
  });
  const preGross = payable + promotion;
  const storedAddsUp = storedCommissionable != null
    && preGross === storedCommissionable + columnAirport + other;
  if (storedCommissionable != null && !storedAddsUp) {
    return { ok: false, reason: "split_mismatch" };
  }
  const quoteAddsUp = quoteRide > 0
    && quoteFinal === quoteRide + columnAirport
    && preGross === quoteFinal + other;
  if (!storedAddsUp && !quoteAddsUp) {
    return { ok: false, reason: "split_mismatch" };
  }
  return {
    ok: true,
    reason: "split_persisted",
    airportPence: columnAirport,
    payablePence: payable,
    commissionablePence: storedCommissionable ?? Math.max(0, preGross - columnAirport - other),
    otherPassThroughPence: other,
    lockedPromotionPence: promotion,
  };
}

export type AlreadyOfferedRestampDecision = {
  action: "unchanged" | "restamp" | "fail_closed";
  reason: string;
  createOffer: false;
  notify: false;
  extendExpiry: false;
  updates: PendingOfferRestampUpdate[];
};

/**
 * Pending, unexpired, non-stacked offers only. Uses the offer's stored wave
 * percent. Does not create, notify, extend expiry, or revive other statuses.
 */
export function decideAlreadyOfferedRestamp(input: {
  nowMs: number;
  trip: Parameters<typeof assessPersistedAirportSplit>[0];
  offers: ExistingOfferForRestamp[];
}): AlreadyOfferedRestampDecision {
  const empty = {
    createOffer: false as const,
    notify: false as const,
    extendExpiry: false as const,
    updates: [] as PendingOfferRestampUpdate[],
  };
  const split = assessPersistedAirportSplit(input.trip);
  if (!split.ok) {
    return { ...empty, action: "fail_closed", reason: split.reason };
  }
  if (split.reason === "airport_absent") {
    return { ...empty, action: "unchanged", reason: "airport_absent" };
  }

  const plan = planExistingPendingOfferRestamp({
    nowMs: input.nowMs,
    payablePence: split.payablePence,
    airportPence: split.airportPence,
    otherPassThroughPence: split.otherPassThroughPence,
    lockedPromotionPence: split.lockedPromotionPence,
    offers: input.offers,
    resolveWavePercent: () => Number.NaN,
    requireStoredCommissionPercent: true,
  });
  const blocking = plan.skipped.filter((row) =>
    row.reason === "rate_unresolved"
    || row.reason === "no_net"
    || row.reason === "stamp_unrepresentable"
  );
  if (blocking.length > 0) {
    return { ...empty, action: "fail_closed", reason: blocking[0].reason };
  }
  const restampedOrAlready = plan.updates.length
    + plan.skipped.filter((row) => row.reason === "already_stamped").length;
  if (restampedOrAlready === 0) {
    return { ...empty, action: "fail_closed", reason: "no_pending_offer_for_stamp" };
  }
  if (plan.updates.length === 0) {
    return { ...empty, action: "unchanged", reason: "already_stamped" };
  }
  return {
    ...empty,
    action: "restamp",
    reason: "split_persisted",
    updates: plan.updates,
  };
}
