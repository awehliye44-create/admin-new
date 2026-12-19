/**
 * Driver statement email is Sent only after provider acceptance.
 * Run: deno test --allow-read --no-check supabase/tests/_shared/driverInvoiceEmailAcceptanceLock.test.ts
 */
import { assertEquals } from "https://deno.land/std@0.224.0/assert/assert_equals.ts";
import { assertFalse } from "https://deno.land/std@0.224.0/assert/assert_false.ts";
import { assertStringIncludes } from "https://deno.land/std@0.224.0/assert/assert_string_includes.ts";

Deno.test("statement email requires provider acceptance id and reconciles later delivery events", async () => {
  const src = await Deno.readTextFile(
    new URL("../../functions/_shared/driverInvoiceService.ts", import.meta.url),
  );
  assertStringIncludes(src, "claim_driver_invoice_email");
  assertStringIncludes(src, "provider_message_id");
  assertStringIncludes(src, "Email provider did not return an acceptance id");
  assertStringIncludes(src, "retrieveResendEmail");
  assertStringIncludes(src, "invoice_email_status: \"accepted\"");
  assertFalse(src.includes("invoice_email_sent: true,\n    invoice_email_status: \"sent\""));
});

Deno.test("manual statement delivery still marks Sent by default", async () => {
  const src = await Deno.readTextFile(
    new URL("../../functions/_shared/deliverDriverStatement.ts", import.meta.url),
  );
  assertStringIncludes(src, "options.markSent !== false");
  assertEquals(src.includes("markSent: false"), false);
});

Deno.test("manual and annual invoice actions stay on the shared invoice service", async () => {
  const src = await Deno.readTextFile(
    new URL("../../functions/admin-driver-invoice/index.ts", import.meta.url),
  );
  assertStringIncludes(src, "handleDriverInvoiceAction");
  assertStringIncludes(src, "annual-taxi-report");
  assertStringIncludes(src, "send_email");
  assertStringIncludes(src, "resend_email");
});
