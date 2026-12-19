import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import { retrieveResendEmail, sendResendEmail } from "../../_shared/resendMail.ts";

/**
 * One controlled provider-acceptance check. Sends only to the owner staff login
 * and does not create statements, invoices, inbox messages, or driver emails.
 */
export async function runControlledStatementDeliveryTest(
  supabase: SupabaseClient,
): Promise<Record<string, unknown>> {
  const { data: owner, error } = await supabase
    .from("staff_profiles")
    .select("user_id")
    .eq("is_owner", true)
    .maybeSingle();
  if (error || !owner?.user_id) {
    return { ok: false, error: "owner_staff_profile_missing" };
  }

  const { data: userData, error: userError } = await supabase.auth.admin.getUserById(owner.user_id);
  const recipient = userData?.user?.email?.trim() ?? "";
  if (userError || !recipient.includes("@")) {
    return { ok: false, error: "owner_email_missing" };
  }

  const sent = await sendResendEmail({
    to: recipient,
    subject: "ONECAB statement automation delivery test",
    html: "<p>Controlled statement-automation delivery test. No driver statement is attached.</p>",
    text: "Controlled statement-automation delivery test. No driver statement is attached.",
    replyTo: false,
    tag: "statement_automation_test",
  });
  if (!sent.ok || !sent.id) {
    return {
      ok: false,
      provider_accepted: false,
      error: sent.ok ? "provider_acceptance_id_missing" : sent.message,
    };
  }

  const status = await retrieveResendEmail(sent.id);
  return {
    ok: true,
    provider_accepted: true,
    provider_message_id: sent.id,
    confirmed_delivery: status.ok ? status.lastEvent : null,
    delivery_lookup_error: status.ok ? null : status.message,
    recipient_domain: recipient.split("@")[1] ?? null,
  };
}
