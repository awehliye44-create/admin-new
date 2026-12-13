/**
 * Canonical settlement engine (Slice 4) — single formula for all writers.
 *
 * Commissionable:
 *   ride_fare + pickup_waiting + stop_waiting + other_commissionable_extras
 * Non-commissionable only:
 *   airport_charge + tip
 *
 * driver_net (ride portion / wallet TRIP_EARNING base) =
 *   commissionable − onecab_gross_commission
 *
 * driver_total =
 *   driver_net + airport + tip
 *
 * onecab_net =
 *   onecab_gross − provider_processing_fee   (fee unknown → null, never invent £0)
 *
 * Identity:
 *   customer_captured =
 *     driver_net + onecab_gross + airport + tip
 *
 * Waiting stays inside commissionable. Provider fee never reduces driver net.
 * No page may re-implement this formula in React.
 */

export const SETTLEMENT_FORMULA_VERSION = "2";
/** Sanity ceiling for commission % (wave/base rates may exceed legacy 15% tier caps). */
export const MAX_COMMISSION_PERCENT = 100;

export type CanonicalSettlementComponents = {
  ride_fare_pence: number;
  pickup_waiting_charge_pence?: number;
  stop_waiting_charge_pence?: number;
  other_commissionable_extras_pence?: number;
  airport_charge_pence?: number;
  tip_pence?: number;
  commission_percent: number;
  /** Provider-confirmed fee only. Unknown → omit/null (never invent £0). */
  provider_processing_fee_pence?: number | null;
  fee_confirmed?: boolean;
};

export type CanonicalSettlementResult = {
  formula_version: string;
  ride_fare_pence: number;
  pickup_waiting_charge_pence: number;
  stop_waiting_charge_pence: number;
  other_commissionable_extras_pence: number;
  commissionable_fare_pence: number;
  airport_charge_pence: number;
  tip_pence: number;
  non_commissionable_pence: number;
  total_customer_charge_pence: number;
  onecab_gross_commission_pence: number;
  /** Ride-portion driver net (excludes airport + tip). */
  driver_net_pence: number;
  /** Driver total including airport + tip. */
  driver_total_earnings_pence: number;
  provider_processing_fee_pence: number | null;
  /** Null when fee not confirmed — never invent net = gross. */
  onecab_net_commission_pence: number | null;
  commission_percent: number;
  capture_identity_balanced: boolean;
  capture_identity_variance_pence: number;
};

function nonNeg(value: unknown): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

export function capTierCommissionPercent(percent: number): number {
  const n = Number(percent);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(MAX_COMMISSION_PERCENT, n);
}

/**
 * Settlement identity (pence):
 * captured = driver_net + gross_commission + airport + tips
 */
export function assertSettlementCaptureIdentity(args: {
  captured_pence: number;
  driver_net_pence: number;
  commission_pence: number;
  airport_charge_pence: number;
  tips_pence: number;
}): { balanced: boolean; variance_pence: number } {
  const rhs =
    Math.max(0, args.driver_net_pence)
    + Math.max(0, args.commission_pence)
    + Math.max(0, args.airport_charge_pence)
    + Math.max(0, args.tips_pence);
  const variance = Math.max(0, args.captured_pence) - rhs;
  return { balanced: variance === 0, variance_pence: variance };
}

export function commissionableFromComponents(args: {
  ride_fare_pence: number;
  pickup_waiting_charge_pence?: number;
  stop_waiting_charge_pence?: number;
  other_commissionable_extras_pence?: number;
}): number {
  return (
    nonNeg(args.ride_fare_pence)
    + nonNeg(args.pickup_waiting_charge_pence)
    + nonNeg(args.stop_waiting_charge_pence)
    + nonNeg(args.other_commissionable_extras_pence)
  );
}

/**
 * Canonical settlement from explicit components (Slice 4 contract).
 */
export function calculateCanonicalSettlement(
  input: CanonicalSettlementComponents,
): CanonicalSettlementResult {
  const ride = nonNeg(input.ride_fare_pence);
  const pickupWaiting = nonNeg(input.pickup_waiting_charge_pence);
  const stopWaiting = nonNeg(input.stop_waiting_charge_pence);
  const otherExtras = nonNeg(input.other_commissionable_extras_pence);
  const airport = nonNeg(input.airport_charge_pence);
  const tip = nonNeg(input.tip_pence);
  const tier = capTierCommissionPercent(input.commission_percent);

  const commissionable = commissionableFromComponents({
    ride_fare_pence: ride,
    pickup_waiting_charge_pence: pickupWaiting,
    stop_waiting_charge_pence: stopWaiting,
    other_commissionable_extras_pence: otherExtras,
  });

  const onecabGross = Math.round((commissionable * tier) / 100);
  const driverNet = Math.max(0, commissionable - onecabGross);
  const driverTotal = driverNet + airport + tip;

  const feeConfirmed = input.fee_confirmed === true
    || (
      input.provider_processing_fee_pence != null
      && Number.isFinite(Number(input.provider_processing_fee_pence))
      && Number(input.provider_processing_fee_pence) > 0
    );
  const fee = feeConfirmed
    ? Math.max(0, Math.round(Number(input.provider_processing_fee_pence)))
    : null;
  const onecabNet = fee != null ? Math.max(0, onecabGross - fee) : null;

  const totalCustomer = commissionable + airport + tip;
  const identity = assertSettlementCaptureIdentity({
    captured_pence: totalCustomer,
    driver_net_pence: driverNet,
    commission_pence: onecabGross,
    airport_charge_pence: airport,
    tips_pence: tip,
  });

  return {
    formula_version: SETTLEMENT_FORMULA_VERSION,
    ride_fare_pence: ride,
    pickup_waiting_charge_pence: pickupWaiting,
    stop_waiting_charge_pence: stopWaiting,
    other_commissionable_extras_pence: otherExtras,
    commissionable_fare_pence: commissionable,
    airport_charge_pence: airport,
    tip_pence: tip,
    non_commissionable_pence: airport + tip,
    total_customer_charge_pence: totalCustomer,
    onecab_gross_commission_pence: onecabGross,
    driver_net_pence: driverNet,
    driver_total_earnings_pence: driverTotal,
    provider_processing_fee_pence: fee,
    onecab_net_commission_pence: onecabNet,
    commission_percent: tier,
    capture_identity_balanced: identity.balanced,
    capture_identity_variance_pence: identity.variance_pence,
  };
}

/** Phase 0b — authoritative settlement contract (promoted + non-promoted). */
export type AuthoritativeSettlementInput = CanonicalSettlementComponents & {
  locked_promotion_pence?: number;
  pre_promotion_commissionable_fare_pence?: number | null;
  financial_outcome?: string | null;
  capture_identity_pence?: number | null;
  /**
   * Platform-retained Scheduled booking fee. Included in capture identity as
   * ONECAB-owned extras; never driver earning.
   */
  scheduled_booking_fee_pence?: number;
};

export type AuthoritativeSettlementResult = {
  formula_version: string;
  gross_fare_pence: number;
  commissionable_fare_pence: number;
  effective_commission_percent: number;
  commission_amount_pence: number;
  promotion_subsidy_pence: number;
  driver_entitlement_pence: number;
  driver_total_earnings_pence: number;
  non_commissionable_extras_pence: number;
  airport_charge_pence: number;
  tip_pence: number;
  provider_processing_fee_pence: number | null;
  onecab_net_commission_pence: number | null;
  capture_identity_pence: number;
  financial_outcome: string | null;
  capture_identity_balanced: boolean;
  capture_identity_variance_pence: number;
};

export function assertAuthoritativeCaptureIdentity(args: {
  captured_pence: number;
  driver_entitlement_pence: number;
  commission_amount_pence: number;
  platform_owned_extras_pence: number;
  promotion_subsidy_pence: number;
}): { balanced: boolean; variance_pence: number } {
  const rhs =
    Math.max(0, args.driver_entitlement_pence)
    + Math.max(0, args.commission_amount_pence)
    + Math.max(0, args.platform_owned_extras_pence)
    - Math.max(0, args.promotion_subsidy_pence);
  const variance = Math.max(0, args.captured_pence) - rhs;
  return { balanced: variance === 0, variance_pence: variance };
}

/** Single formula owner for promoted and non-promoted trips. */
export function computeAuthoritativeSettlement(
  input: AuthoritativeSettlementInput,
): AuthoritativeSettlementResult {
  const lockedPromo = nonNeg(input.locked_promotion_pence);
  const airport = nonNeg(input.airport_charge_pence);
  const scheduledFee = nonNeg(input.scheduled_booking_fee_pence);
  const tip = nonNeg(input.tip_pence);
  const tier = capTierCommissionPercent(input.commission_percent);

  let canonical: CanonicalSettlementResult;
  let promotionSubsidy = 0;
  let commissionAfterPromo = 0;

  if (lockedPromo > 0 && input.pre_promotion_commissionable_fare_pence != null) {
    const commissionable = Math.max(0, nonNeg(input.pre_promotion_commissionable_fare_pence));
    const grossCommission = Math.round((commissionable * tier) / 100);
    const driverNet = Math.max(0, commissionable - grossCommission);
    promotionSubsidy = lockedPromo;
    commissionAfterPromo = grossCommission - promotionSubsidy;
    const feeConfirmed = input.fee_confirmed === true
      || (input.provider_processing_fee_pence != null && Number(input.provider_processing_fee_pence) > 0);
    const fee = feeConfirmed
      ? Math.max(0, Math.round(Number(input.provider_processing_fee_pence)))
      : null;
    // Scheduled fee is customer-payable / ONECAB-retained — not driver earning.
    const totalCustomer = commissionable + airport + tip + scheduledFee;
    canonical = {
      formula_version: SETTLEMENT_FORMULA_VERSION,
      ride_fare_pence: commissionable,
      pickup_waiting_charge_pence: 0,
      stop_waiting_charge_pence: 0,
      other_commissionable_extras_pence: 0,
      commissionable_fare_pence: commissionable,
      airport_charge_pence: airport,
      tip_pence: tip,
      non_commissionable_pence: airport + tip + scheduledFee,
      total_customer_charge_pence: totalCustomer,
      onecab_gross_commission_pence: grossCommission,
      driver_net_pence: driverNet,
      driver_total_earnings_pence: driverNet + airport + tip,
      provider_processing_fee_pence: fee,
      onecab_net_commission_pence: fee != null ? Math.max(0, commissionAfterPromo - fee) : null,
      commission_percent: tier,
      capture_identity_balanced: true,
      capture_identity_variance_pence: 0,
    };
  } else {
    canonical = calculateCanonicalSettlement(input);
    commissionAfterPromo = canonical.onecab_gross_commission_pence;
  }

  const captured = input.capture_identity_pence != null && input.capture_identity_pence > 0
    ? Math.round(Number(input.capture_identity_pence))
    : canonical.total_customer_charge_pence + (lockedPromo > 0 ? 0 : scheduledFee);

  const identity = assertAuthoritativeCaptureIdentity({
    captured_pence: captured,
    driver_entitlement_pence: canonical.driver_net_pence,
    commission_amount_pence: canonical.onecab_gross_commission_pence,
    // Airport passes through to driver; scheduled fee is retained by ONECAB.
    platform_owned_extras_pence: airport + tip + scheduledFee,
    promotion_subsidy_pence: promotionSubsidy,
  });

  return {
    formula_version: canonical.formula_version,
    gross_fare_pence: canonical.commissionable_fare_pence + airport + tip,
    commissionable_fare_pence: canonical.commissionable_fare_pence,
    effective_commission_percent: tier,
    commission_amount_pence: canonical.onecab_gross_commission_pence,
    promotion_subsidy_pence: promotionSubsidy,
    driver_entitlement_pence: canonical.driver_net_pence,
    driver_total_earnings_pence: canonical.driver_total_earnings_pence,
    non_commissionable_extras_pence: canonical.non_commissionable_pence,
    airport_charge_pence: airport,
    tip_pence: tip,
    provider_processing_fee_pence: canonical.provider_processing_fee_pence,
    onecab_net_commission_pence: canonical.onecab_net_commission_pence,
    capture_identity_pence: captured,
    financial_outcome: input.financial_outcome ?? null,
    capture_identity_balanced: identity.balanced,
    capture_identity_variance_pence: identity.variance_pence,
  };
}
