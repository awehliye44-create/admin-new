/**
 * Mapbox usage attribution + cost-alert policy (Sprint B).
 *
 * Logs structured consumption signals for Console reconciliation.
 * Budget alerts MUST NEVER silently disable booking, dispatch, or navigation.
 */

export type MapboxApplication =
  | "driver"
  | "customer"
  | "admin"
  | "hub"
  | "website"
  | "edge"
  | "unknown";

export type MapboxApiFamily =
  | "map_matching"
  | "directions"
  | "geocoding"
  | "search_box"
  | "static_images"
  | "matrix"
  | "tiles"
  | "token_issue"
  | "other";

export type MapboxTokenCallerKind = "anonymous" | "anon" | "user" | "service";

export const MAPBOX_COST_ALERT_POLICY = {
  /** Soft warn when estimated monthly Map Matching exceeds this (USD product). */
  matchingUsdWarn: 50,
  /** Critical warn threshold (USD product) — alert only, never kill services. */
  matchingUsdCritical: 150,
  /**
   * Permanent: alerts never disable critical paths.
   * Any future automation must keep this false / refuse kill switches.
   */
  allowSilentServiceDisable: false,
} as const;

export type MapboxUsageEvent = {
  application: MapboxApplication;
  api: MapboxApiFamily;
  workflow: string;
  units?: number;
  meta?: Record<string, unknown>;
};

export function recordMapboxUsage(event: MapboxUsageEvent): void {
  console.log(
    JSON.stringify({
      type: "mapbox.usage",
      application: event.application,
      api: event.api,
      workflow: event.workflow,
      units: event.units ?? 1,
      meta: event.meta ?? {},
      ts: new Date().toISOString(),
    }),
  );
}

export function recordMapboxTokenIssue(args: {
  platform: string;
  workflow: string;
  callerKind: MapboxTokenCallerKind;
  allowed: boolean;
  reason: string;
  source?: string;
}): void {
  recordMapboxUsage({
    application: args.platform === "web" ? "website" : "edge",
    api: "token_issue",
    workflow: args.workflow || "get-mapbox-token",
    units: 1,
    meta: {
      platform: args.platform,
      callerKind: args.callerKind,
      allowed: args.allowed,
      reason: args.reason,
      source: args.source ?? null,
    },
  });
}

export type MapboxCostAlertDecision =
  | { alert: false }
  | {
    alert: true;
    severity: "warn" | "critical";
    estimatedMatchingUsd: number;
    /** Always false — services must keep running. */
    disableServices: false;
    message: string;
  };

/**
 * Pure alert decision from estimated Map Matching product USD.
 * Never returns disableServices: true.
 */
export function evaluateMapboxMatchingCostAlert(
  estimatedMatchingUsd: number,
): MapboxCostAlertDecision {
  if (MAPBOX_COST_ALERT_POLICY.allowSilentServiceDisable) {
    // Hard fail closed in code review / tests — policy must stay false.
    throw new Error("MAPBOX_COST_ALERT_POLICY.allowSilentServiceDisable must remain false");
  }
  if (estimatedMatchingUsd >= MAPBOX_COST_ALERT_POLICY.matchingUsdCritical) {
    return {
      alert: true,
      severity: "critical",
      estimatedMatchingUsd,
      disableServices: false,
      message:
        `Map Matching spend ~$${estimatedMatchingUsd.toFixed(2)} — investigate; do not disable booking/dispatch/navigation.`,
    };
  }
  if (estimatedMatchingUsd >= MAPBOX_COST_ALERT_POLICY.matchingUsdWarn) {
    return {
      alert: true,
      severity: "warn",
      estimatedMatchingUsd,
      disableServices: false,
      message:
        `Map Matching spend ~$${estimatedMatchingUsd.toFixed(2)} approaching budget — investigate cosmetic loops.`,
    };
  }
  return { alert: false };
}

export function emitMapboxMatchingCostAlert(
  estimatedMatchingUsd: number,
): MapboxCostAlertDecision {
  const decision = evaluateMapboxMatchingCostAlert(estimatedMatchingUsd);
  if (decision.alert) {
    console.warn(
      JSON.stringify({
        type: "mapbox.cost_alert",
        severity: decision.severity,
        estimatedMatchingUsd: decision.estimatedMatchingUsd,
        disableServices: decision.disableServices,
        message: decision.message,
        ts: new Date().toISOString(),
      }),
    );
  }
  return decision;
}
