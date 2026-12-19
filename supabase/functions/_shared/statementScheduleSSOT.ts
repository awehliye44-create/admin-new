/**
 * Statement automation schedule SSOT.
 * Generation day, send hour, timezone, and statement period all come from the
 * saved Admin configuration. Nothing here hardcodes the 2nd, 09:00, or a period.
 */

export interface StatementScheduleInput {
  is_auto_generate_enabled: boolean;
  is_auto_send_enabled: boolean;
  frequency: string;
  generation_day: number;
  send_mode: string;
  send_day: number | null;
  send_hour: number;
  statement_period_mode: string;
  custom_period_days: number | null;
  timezone: string;
  /** Set at production activation. Missed-window recovery ignores earlier windows. */
  automation_activated_at?: string | null;
}

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
}

export interface StatementPeriod {
  periodStart: string;
  periodEnd: string;
}

export interface StatementAutomationDecision {
  timeZone: string;
  generationDue: boolean;
  deliveryDue: boolean;
  period: StatementPeriod | null;
  generationAt: string | null;
  nextGenerationAt: string | null;
  reason: string;
}

const DEFAULT_TIME_ZONE = "Europe/London";

export function normalizeTimeZone(timeZone: string | null | undefined): string {
  const tz = (timeZone ?? "").trim();
  if (!tz) return DEFAULT_TIME_ZONE;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: tz }).format(new Date());
    return tz;
  } catch {
    return DEFAULT_TIME_ZONE;
  }
}

export function zonedParts(instant: Date, timeZone: string): ZonedParts {
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone: normalizeTimeZone(timeZone),
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const parts = Object.fromEntries(fmt.formatToParts(instant).map((part) => [part.type, part.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour),
    minute: Number(parts.minute),
  };
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function resolvedGenerationDay(year: number, month: number, generationDay: number): number {
  const last = daysInMonth(year, month);
  if (!Number.isFinite(generationDay) || generationDay <= 0) return last;
  return Math.min(Math.trunc(generationDay), last);
}

/** UTC instant for a wall-clock time in the configured IANA timezone, including DST. */
export function zonedWallTimeToUtc(
  year: number,
  month: number,
  day: number,
  hour: number,
  timeZone: string,
): Date {
  const tz = normalizeTimeZone(timeZone);
  let utc = Date.UTC(year, month - 1, day, hour, 0, 0);
  for (let i = 0; i < 4; i++) {
    const parts = zonedParts(new Date(utc), tz);
    const wanted = Date.UTC(year, month - 1, day, hour, 0, 0);
    const actual = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, 0);
    const delta = wanted - actual;
    if (delta === 0) break;
    utc += delta;
  }
  return new Date(utc);
}

export function addCalendarMonths(year: number, month: number, delta: number): { year: number; month: number } {
  const index = year * 12 + (month - 1) + delta;
  return { year: Math.floor(index / 12), month: (index % 12) + 1 };
}

export function generationInstant(
  year: number,
  month: number,
  config: Pick<StatementScheduleInput, "generation_day" | "send_hour" | "timezone">,
): Date {
  const day = resolvedGenerationDay(year, month, config.generation_day);
  const hour = Math.min(23, Math.max(0, Math.trunc(config.send_hour || 0)));
  return zonedWallTimeToUtc(year, month, day, hour, config.timezone);
}

function isoDate(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function previousCalendarMonth(year: number, month: number): StatementPeriod {
  const prev = addCalendarMonths(year, month, -1);
  return {
    periodStart: isoDate(prev.year, prev.month, 1),
    periodEnd: isoDate(prev.year, prev.month, daysInMonth(prev.year, prev.month)),
  };
}

export function resolveStatementPeriod(
  config: StatementScheduleInput,
  generationAt: Date,
): StatementPeriod {
  const parts = zonedParts(generationAt, config.timezone);
  if (config.statement_period_mode === "current_month_to_date") {
    return {
      periodStart: isoDate(parts.year, parts.month, 1),
      periodEnd: isoDate(parts.year, parts.month, parts.day),
    };
  }
  if (config.statement_period_mode === "custom") {
    const daysBack = Math.max(1, Math.trunc(config.custom_period_days || 30));
    const end = Date.UTC(parts.year, parts.month - 1, parts.day);
    const start = new Date(end - (daysBack - 1) * 86400000);
    return {
      periodStart: isoDate(start.getUTCFullYear(), start.getUTCMonth() + 1, start.getUTCDate()),
      periodEnd: isoDate(parts.year, parts.month, parts.day),
    };
  }
  return previousCalendarMonth(parts.year, parts.month);
}

function latestPassedGeneration(
  config: StatementScheduleInput,
  now: Date,
): { at: Date; year: number; month: number } | null {
  const parts = zonedParts(now, config.timezone);
  const thisMonth = generationInstant(parts.year, parts.month, config);
  if (now.getTime() >= thisMonth.getTime()) {
    return { at: thisMonth, year: parts.year, month: parts.month };
  }
  const prev = addCalendarMonths(parts.year, parts.month, -1);
  return { at: generationInstant(prev.year, prev.month, config), year: prev.year, month: prev.month };
}

function nextGenerationAfter(config: StatementScheduleInput, now: Date): Date {
  const parts = zonedParts(now, config.timezone);
  const thisMonth = generationInstant(parts.year, parts.month, config);
  if (now.getTime() < thisMonth.getTime()) return thisMonth;
  const next = addCalendarMonths(parts.year, parts.month, 1);
  return generationInstant(next.year, next.month, config);
}

export function scheduledSendInstant(
  config: StatementScheduleInput,
  generationAt: Date,
): Date | null {
  if (config.send_mode !== "scheduled") return null;
  const parts = zonedParts(generationAt, config.timezone);
  const sendDayRaw = config.send_day ?? config.generation_day;
  let year = parts.year;
  let month = parts.month;
  const generationDay = resolvedGenerationDay(year, month, config.generation_day);
  const sendDay = resolvedGenerationDay(year, month, sendDayRaw);
  if (sendDay < generationDay) {
    const next = addCalendarMonths(year, month, 1);
    year = next.year;
    month = next.month;
  }
  const day = resolvedGenerationDay(year, month, sendDayRaw);
  const hour = Math.min(23, Math.max(0, Math.trunc(config.send_hour || 0)));
  return zonedWallTimeToUtc(year, month, day, hour, config.timezone);
}

/**
 * Decide whether the latest due monthly window should generate or deliver.
 * Older missed months are intentionally excluded so a late recovery cannot
 * create or email historical statements.
 */
export function resolveStatementAutomationDecision(
  config: StatementScheduleInput,
  now: Date,
  periodAlreadyGenerated: boolean,
): StatementAutomationDecision {
  const timeZone = normalizeTimeZone(config.timezone);
  const normalized = { ...config, timezone: timeZone };
  if (!config.is_auto_generate_enabled || config.frequency === "manual") {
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
  if (config.frequency !== "monthly") {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period: null,
      generationAt: null,
      nextGenerationAt: null,
      reason: "unsupported_frequency",
    };
  }

  const latest = latestPassedGeneration(normalized, now);
  const nextAt = nextGenerationAfter(normalized, now);
  if (!latest) {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period: null,
      generationAt: null,
      nextGenerationAt: nextAt.toISOString(),
      reason: "not_due",
    };
  }

  const period = resolveStatementPeriod(normalized, latest.at);
  const activatedAt = config.automation_activated_at ? Date.parse(config.automation_activated_at) : Number.NaN;
  const windowEligible = Number.isFinite(activatedAt) && latest.at.getTime() >= activatedAt;
  if (!windowEligible) {
    return {
      timeZone,
      generationDue: false,
      deliveryDue: false,
      period,
      generationAt: latest.at.toISOString(),
      nextGenerationAt: nextAt.toISOString(),
      reason: "before_activation",
    };
  }

  const generationDue = !periodAlreadyGenerated;
  let deliveryDue = false;
  if (config.is_auto_send_enabled && periodAlreadyGenerated) {
    if (config.send_mode === "scheduled") {
      const sendAt = scheduledSendInstant(normalized, latest.at);
      deliveryDue = !!sendAt && now.getTime() >= sendAt.getTime();
    } else {
      deliveryDue = true;
    }
  }

  return {
    timeZone,
    generationDue,
    deliveryDue,
    period,
    generationAt: latest.at.toISOString(),
    nextGenerationAt: generationDue ? latest.at.toISOString() : nextAt.toISOString(),
    reason: generationDue ? "generation_due" : deliveryDue ? "delivery_due" : "waiting_for_next_generation",
  };
}
