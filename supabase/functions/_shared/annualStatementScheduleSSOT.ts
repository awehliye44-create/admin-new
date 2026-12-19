/**
 * Annual statement schedule SSOT.
 * Period mode, days after period end, hour, and timezone all come from the
 * saved Admin configuration. Nothing here hardcodes a tax year or send hour.
 */

import {
  normalizeTimeZone,
  zonedParts,
  zonedWallTimeToUtc,
} from "./statementScheduleSSOT.ts";

export type AnnualPeriodMode = "tax_year" | "calendar_year";

export interface AnnualStatementScheduleInput {
  is_auto_generate_enabled: boolean;
  is_auto_send_enabled: boolean;
  period_mode: string | null;
  generation_days_after_period_end: number | null;
  send_hour: number | null;
  timezone: string | null;
  automation_activated_at?: string | null;
}

export interface AnnualStatementPeriod {
  periodStart: string;
  periodEnd: string;
}

export interface AnnualStatementAutomationDecision {
  timeZone: string;
  generationDue: boolean;
  deliveryDue: boolean;
  period: AnnualStatementPeriod | null;
  generationAt: string | null;
  nextGenerationAt: string | null;
  reason: string;
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function addDays(year: number, month: number, day: number, delta: number): { year: number; month: number; day: number } {
  const utc = new Date(Date.UTC(year, month - 1, day + delta));
  return { year: utc.getUTCFullYear(), month: utc.getUTCMonth() + 1, day: utc.getUTCDate() };
}

export function annualPeriodForEndYear(mode: AnnualPeriodMode, endYear: number): AnnualStatementPeriod {
  if (mode === "calendar_year") {
    return { periodStart: isoDate(endYear, 1, 1), periodEnd: isoDate(endYear, 12, 31) };
  }
  return { periodStart: isoDate(endYear - 1, 4, 6), periodEnd: isoDate(endYear, 4, 5) };
}

function periodEndParts(period: AnnualStatementPeriod): { year: number; month: number; day: number } {
  const [year, month, day] = period.periodEnd.split("-").map(Number);
  return { year, month, day };
}

export function annualGenerationInstant(
  period: AnnualStatementPeriod,
  config: Pick<AnnualStatementScheduleInput, "generation_days_after_period_end" | "send_hour" | "timezone">,
): Date | null {
  if (config.generation_days_after_period_end == null || config.send_hour == null || !config.timezone) return null;
  const end = periodEndParts(period);
  const days = Math.trunc(config.generation_days_after_period_end);
  const hour = Math.min(23, Math.max(0, Math.trunc(config.send_hour)));
  const when = addDays(end.year, end.month, end.day, days);
  return zonedWallTimeToUtc(when.year, when.month, when.day, hour, config.timezone);
}

function latestCompletedEndYear(mode: AnnualPeriodMode, now: Date, timeZone: string): number {
  const parts = zonedParts(now, timeZone);
  if (mode === "calendar_year") return parts.year - 1;
  const taxYearEndedThisYear = parts.month > 4 || (parts.month === 4 && parts.day >= 6);
  return taxYearEndedThisYear ? parts.year : parts.year - 1;
}

function nextPeriodEndYear(mode: AnnualPeriodMode, completedEndYear: number): number {
  return completedEndYear + 1;
}

export function resolveAnnualStatementAutomationDecision(
  config: AnnualStatementScheduleInput,
  now: Date,
  periodAlreadyGenerated: boolean,
): AnnualStatementAutomationDecision {
  const timeZone = normalizeTimeZone(config.timezone);
  if (!config.is_auto_generate_enabled) {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period: null,
      generationAt: null,
      nextGenerationAt: null,
      reason: "auto_generate_disabled",
    };
  }
  if (config.period_mode !== "tax_year" && config.period_mode !== "calendar_year") {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period: null,
      generationAt: null,
      nextGenerationAt: null,
      reason: "period_mode_required",
    };
  }
  if (config.generation_days_after_period_end == null || config.send_hour == null || !config.timezone) {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period: null,
      generationAt: null,
      nextGenerationAt: null,
      reason: "schedule_incomplete",
    };
  }

  const mode = config.period_mode;
  const completedEndYear = latestCompletedEndYear(mode, now, timeZone);
  const completed = annualPeriodForEndYear(mode, completedEndYear);
  const generationAt = annualGenerationInstant(completed, { ...config, timezone: timeZone });
  const nextPeriod = annualPeriodForEndYear(mode, nextPeriodEndYear(mode, completedEndYear));
  const nextAt = annualGenerationInstant(nextPeriod, { ...config, timezone: timeZone });

  if (!generationAt || !nextAt) {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period: null,
      generationAt: null,
      nextGenerationAt: null,
      reason: "schedule_incomplete",
    };
  }

  if (now.getTime() < generationAt.getTime()) {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period: completed,
      generationAt: generationAt.toISOString(),
      nextGenerationAt: generationAt.toISOString(),
      reason: "not_due",
    };
  }

  const activatedAt = config.automation_activated_at ? Date.parse(config.automation_activated_at) : Number.NaN;
  const windowEligible = Number.isFinite(activatedAt) && generationAt.getTime() >= activatedAt;
  if (!windowEligible) {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period: completed,
      generationAt: generationAt.toISOString(),
      nextGenerationAt: nextAt.toISOString(),
      reason: "before_activation",
    };
  }

  const generationDue = !periodAlreadyGenerated;
  const deliveryDue = config.is_auto_send_enabled && periodAlreadyGenerated;
  return {
    timeZone,
    generationDue,
    deliveryDue,
    period: completed,
    generationAt: generationAt.toISOString(),
    nextGenerationAt: generationDue ? generationAt.toISOString() : nextAt.toISOString(),
    reason: generationDue ? "generation_due" : deliveryDue ? "delivery_due" : "waiting_for_next_generation",
  };
}
