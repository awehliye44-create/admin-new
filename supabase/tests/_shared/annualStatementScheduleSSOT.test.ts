import { assertEquals } from "https://deno.land/std@0.224.0/assert/assert_equals.ts";
import {
  annualPeriodForEndYear,
  resolveAnnualStatementAutomationDecision,
} from "../../functions/_shared/annualStatementScheduleSSOT.ts";

const base = {
  is_auto_generate_enabled: true,
  is_auto_send_enabled: true,
  period_mode: "tax_year",
  generation_days_after_period_end: 1,
  send_hour: 9,
  timezone: "Europe/London",
  automation_activated_at: "2026-12-19T12:00:00.000Z",
};

Deno.test("UK tax year period is 6 April to 5 April", () => {
  assertEquals(annualPeriodForEndYear("tax_year", 2027), {
    periodStart: "2026-04-06",
    periodEnd: "2027-04-05",
  });
});

Deno.test("annual automation stays off until Admin enables it", () => {
  const decision = resolveAnnualStatementAutomationDecision(
    { ...base, is_auto_generate_enabled: false },
    new Date("2027-04-07T10:00:00.000Z"),
    false,
  );
  assertEquals(decision.generationDue, false);
  assertEquals(decision.reason, "auto_generate_disabled");
});

Deno.test("tax year completed before activation is not generated", () => {
  const decision = resolveAnnualStatementAutomationDecision(
    base,
    new Date("2026-12-20T12:00:00.000Z"),
    false,
  );
  assertEquals(decision.period, { periodStart: "2025-04-06", periodEnd: "2026-04-05" });
  assertEquals(decision.generationDue, false);
  assertEquals(decision.reason, "before_activation");
});

Deno.test("next tax year after activation generates after the saved delay", () => {
  const decision = resolveAnnualStatementAutomationDecision(
    base,
    new Date("2027-04-06T09:30:00.000Z"),
    false,
  );
  assertEquals(decision.period, { periodStart: "2026-04-06", periodEnd: "2027-04-05" });
  assertEquals(decision.generationDue, true);
  assertEquals(decision.reason, "generation_due");
});

Deno.test("calendar year uses the saved Admin period mode", () => {
  const decision = resolveAnnualStatementAutomationDecision(
    { ...base, period_mode: "calendar_year" },
    new Date("2027-01-02T10:00:00.000Z"),
    false,
  );
  assertEquals(decision.period, { periodStart: "2026-01-01", periodEnd: "2026-12-31" });
  assertEquals(decision.generationDue, true);
});
