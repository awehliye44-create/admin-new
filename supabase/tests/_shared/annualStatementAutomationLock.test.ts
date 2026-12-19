import { assertFalse } from "https://deno.land/std@0.224.0/assert/assert_false.ts";
import { assertStringIncludes } from "https://deno.land/std@0.224.0/assert/assert_string_includes.ts";

Deno.test("annual automation uses saved config, shared aggregation, and portal publish before email", async () => {
  const annual = await Deno.readTextFile(
    new URL("../../functions/auto-generate-statements/lib/annualStatementAutomation.ts", import.meta.url),
  );
  const publish = await Deno.readTextFile(
    new URL("../../functions/auto-generate-statements/lib/publishStatementToDriverAccount.ts", import.meta.url),
  );
  const scheduler = await Deno.readTextFile(
    new URL("../../functions/auto-generate-statements/index.ts", import.meta.url),
  );
  assertStringIncludes(scheduler, "runAnnualStatementAutomation");
  assertStringIncludes(annual, "annual_statement_schedule_configs");
  assertStringIncludes(annual, "aggregateDriverInvoice");
  assertStringIncludes(annual, "publishStatementToDriverAccount");
  assertStringIncludes(annual, "sendDriverInvoiceEmail");
  assertStringIncludes(annual, "auto_annual");
  assertStringIncludes(publish, "markSent: true");
  assertFalse(publish.includes("invoice_email_sent"));
  assertFalse(annual.includes("2025-04-06"));
});
