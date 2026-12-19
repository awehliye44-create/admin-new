/**
 * Statement automation schedule SSOT.
 * Run: deno test --allow-read supabase/tests/_shared/statementScheduleSSOT.test.ts
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/assert_equals.ts";
import {
  generationInstant,
  resolveStatementAutomationDecision,
  resolveStatementPeriod,
  zonedParts,
  zonedWallTimeToUtc,
  type StatementScheduleInput,
} from "../../functions/_shared/statementScheduleSSOT.ts";

const base: StatementScheduleInput = {
  is_auto_generate_enabled: true,
  is_auto_send_enabled: true,
  frequency: "monthly",
  generation_day: 2,
  send_mode: "immediate",
  send_day: null,
  send_hour: 9,
  statement_period_mode: "previous_month",
  custom_period_days: null,
  timezone: "Europe/London",
  automation_activated_at: "2026-01-01T00:00:00.000Z",
};

Deno.test("previous calendar month uses the configured timezone, not UTC date rollover", () => {
  const generationAt = zonedWallTimeToUtc(2027, 1, 2, 9, "Europe/London");
  assertEquals(resolveStatementPeriod(base, generationAt), {
    periodStart: "2026-12-01",
    periodEnd: "2026-12-31",
  });
});

Deno.test("Europe/London generation hour follows GMT and BST", () => {
  const winter = generationInstant(2027, 1, base);
  const summer = generationInstant(2026, 7, base);
  assertEquals(winter.toISOString(), "2027-01-02T09:00:00.000Z");
  assertEquals(summer.toISOString(), "2026-07-02T08:00:00.000Z");
  assertEquals(zonedParts(summer, "Europe/London").hour, 9);
});

Deno.test("generation stays disabled when Auto-Generate is off", () => {
  const decision = resolveStatementAutomationDecision(
    { ...base, is_auto_generate_enabled: false },
    new Date("2026-12-02T09:05:00.000Z"),
    false,
  );
  assertEquals(decision.generationDue, false);
  assertEquals(decision.reason, "auto_generate_disabled");
});

Deno.test("configured generation hour has not arrived, but a missed previous window can still recover", () => {
  const missed = resolveStatementAutomationDecision(
    base,
    new Date("2026-12-02T08:59:00.000Z"),
    false,
  );
  assertEquals(missed.generationDue, true);
  assertEquals(missed.period, { periodStart: "2026-10-01", periodEnd: "2026-10-31" });

  const waiting = resolveStatementAutomationDecision(
    base,
    new Date("2026-12-02T08:59:00.000Z"),
    true,
  );
  assertEquals(waiting.generationDue, false);
  assertEquals(waiting.nextGenerationAt, "2026-12-02T09:00:00.000Z");

  const onHour = resolveStatementAutomationDecision(
    base,
    new Date("2026-12-02T09:00:00.000Z"),
    false,
  );
  assertEquals(onHour.generationDue, true);
  assertEquals(onHour.period, { periodStart: "2026-11-01", periodEnd: "2026-11-30" });
});

Deno.test("missed current window recovers only the latest previous month", () => {
  const decision = resolveStatementAutomationDecision(
    base,
    new Date("2026-12-19T07:00:00.000Z"),
    false,
  );
  assertEquals(decision.generationDue, true);
  assertEquals(decision.period, { periodStart: "2026-11-01", periodEnd: "2026-11-30" });
});

Deno.test("already generated current period waits for the next configured day", () => {
  const decision = resolveStatementAutomationDecision(
    base,
    new Date("2026-12-19T07:00:00.000Z"),
    true,
  );
  assertEquals(decision.generationDue, false);
  assertEquals(decision.deliveryDue, true);
  assertEquals(decision.nextGenerationAt, "2027-01-02T09:00:00.000Z");
  assertEquals(decision.period, { periodStart: "2026-11-01", periodEnd: "2026-11-30" });
});

Deno.test("Auto-Send off still allows generation and blocks delivery", () => {
  const decision = resolveStatementAutomationDecision(
    { ...base, is_auto_send_enabled: false },
    new Date("2026-12-19T07:00:00.000Z"),
    true,
  );
  assertEquals(decision.generationDue, false);
  assertEquals(decision.deliveryDue, false);
});

Deno.test("scheduled delivery waits until the configured send day", () => {
  const scheduled = { ...base, send_mode: "scheduled", send_day: 5 };
  const before = resolveStatementAutomationDecision(
    scheduled,
    new Date("2026-12-04T09:05:00.000Z"),
    true,
  );
  const after = resolveStatementAutomationDecision(
    scheduled,
    new Date("2026-12-05T09:05:00.000Z"),
    true,
  );
  assertEquals(before.deliveryDue, false);
  assertEquals(after.deliveryDue, true);
});

Deno.test("missed-window recovery ignores windows before production activation", () => {
  const decision = resolveStatementAutomationDecision(
    { ...base, automation_activated_at: "2026-12-19T08:00:00.000Z" },
    new Date("2026-12-19T08:05:00.000Z"),
    false,
  );
  assertEquals(decision.generationDue, false);
  assertEquals(decision.deliveryDue, false);
  assertEquals(decision.reason, "before_activation");
  assertEquals(decision.nextGenerationAt, "2027-01-02T09:00:00.000Z");
  assertEquals(decision.period, { periodStart: "2026-11-01", periodEnd: "2026-11-30" });
});

Deno.test("after activation, the next configured generation covers the previous month", () => {
  const decision = resolveStatementAutomationDecision(
    { ...base, automation_activated_at: "2026-12-19T08:00:00.000Z" },
    new Date("2027-01-02T09:00:00.000Z"),
    false,
  );
  assertEquals(decision.generationDue, true);
  assertEquals(decision.period, { periodStart: "2026-12-01", periodEnd: "2026-12-31" });
  assertEquals(decision.generationAt, "2027-01-02T09:00:00.000Z");
});

Deno.test("last-day generation uses the real month end", () => {
  const instant = generationInstant(2026, 2, { ...base, generation_day: 0 });
  assertEquals(zonedParts(instant, "Europe/London").day, 28);
});
