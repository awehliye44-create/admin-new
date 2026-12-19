import { createClient, type SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import { assertCronOrServiceRoleAuth } from "../_shared/cronEdgeAuth.ts";
import { aggregateDriverInvoice, buildInvoiceItems } from "../_shared/driverInvoiceAggregation.ts";
import { deliverDriverStatement } from "../_shared/deliverDriverStatement.ts";
import { generateDriverInvoicePdfOnly, sendDriverInvoiceEmail } from "../_shared/driverInvoiceService.ts";
import {
  resolveStatementAutomationDecision,
  type StatementScheduleInput,
} from "../_shared/statementScheduleSSOT.ts";
import { retrieveResendEmail } from "../_shared/resendMail.ts";
import { publishStatementToDriverAccount } from "./lib/publishStatementToDriverAccount.ts";
import { runAnnualStatementAutomation } from "./lib/annualStatementAutomation.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, x-onecab-cron-secret",
};

type ScheduleConfig = StatementScheduleInput & {
  id: string;
  due_days_after_generation: number;
  scope_type: string;
  scope_region_id: string | null;
  scope_service_area_id: string | null;
};

async function claimLock(supabase: SupabaseClient, owner: string): Promise<boolean> {
  const { data, error } = await supabase.rpc("try_claim_statement_automation", {
    p_owner: owner,
    p_seconds: 540,
  });
  if (error) throw error;
  return data === true;
}

async function releaseLock(supabase: SupabaseClient, owner: string): Promise<void> {
  await supabase.rpc("release_statement_automation", { p_owner: owner });
}

async function scopedRegionIds(
  supabase: SupabaseClient,
  config: ScheduleConfig,
): Promise<string[]> {
  if (config.scope_type === "region" && config.scope_region_id) return [config.scope_region_id];
  if (config.scope_type === "service_area" && config.scope_service_area_id) {
    const { data: sa } = await supabase
      .from("service_areas")
      .select("region_id")
      .eq("id", config.scope_service_area_id)
      .maybeSingle();
    return sa?.region_id ? [sa.region_id] : [];
  }
  const { data: allRegions } = await supabase.from("regions").select("id").eq("status", "active");
  return (allRegions ?? []).map((row: { id: string }) => row.id);
}

async function periodAlreadyGenerated(
  supabase: SupabaseClient,
  config: ScheduleConfig,
  periodStart: string,
  periodEnd: string,
): Promise<boolean> {
  const regionIds = await scopedRegionIds(supabase, config);
  if (regionIds.length === 0) return false;

  const { data, error } = await supabase
    .from("statement_runs")
    .select("region_id, status")
    .eq("schedule_config_id", config.id)
    .eq("triggered_by", "auto")
    .eq("period_start", periodStart)
    .eq("period_end", periodEnd)
    .in("status", ["completed", "sent", "generating"]);
  if (error) throw error;

  const runs = data ?? [];
  if (runs.some((run: { status: string }) => run.status === "generating")) return false;
  const finished = new Set(
    runs
      .filter((run: { status: string }) => run.status === "completed" || run.status === "sent")
      .map((run: { region_id: string }) => run.region_id),
  );
  return regionIds.every((regionId) => finished.has(regionId));
}

async function deliverAutomaticInvoice(
  supabase: SupabaseClient,
  invoiceId: string,
): Promise<{ ok: boolean; error?: string }> {
  const { data: invoice, error } = await supabase
    .from("invoices")
    .select("id, pdf_storage_path, invoice_email_sent, invoice_email_status, provider_message_id")
    .eq("id", invoiceId)
    .single();
  if (error || !invoice) return { ok: false, error: error?.message ?? "invoice_missing" };

  if (invoice.invoice_email_status === "bounced" || invoice.invoice_email_status === "complained") {
    return { ok: false, error: `email_${invoice.invoice_email_status}` };
  }

  // Retry path: never recreate the statement or invoice. Generate a PDF only when missing.
  if (!invoice.pdf_storage_path) {
    const pdf = await generateDriverInvoicePdfOnly(supabase, invoiceId);
    if (!pdf.ok) return { ok: false, error: pdf.error ?? "pdf_failed" };
  }

  const published = await publishStatementToDriverAccount(supabase, invoiceId);
  if (!published.ok) return { ok: false, error: published.error ?? "portal_publish_failed" };

  if (invoice.invoice_email_sent || invoice.provider_message_id) return { ok: true };

  const emailed = await sendDriverInvoiceEmail(supabase, invoiceId, false);
  if (!emailed.ok) {
    return { ok: false, error: emailed.error ?? "email_failed" };
  }
  return { ok: true };
}

async function deliverPendingAutomaticStatements(
  supabase: SupabaseClient,
  config: ScheduleConfig,
  periodStart: string,
  periodEnd: string,
): Promise<{ sent: number; failed: number }> {
  const { data: runs, error: runError } = await supabase
    .from("statement_runs")
    .select("id")
    .eq("schedule_config_id", config.id)
    .eq("triggered_by", "auto")
    .eq("auto_delivery_requested", true)
    .eq("period_start", periodStart)
    .eq("period_end", periodEnd);
  if (runError) throw runError;

  let sent = 0;
  let failed = 0;
  for (const run of runs ?? []) {
    const { data: invoices, error } = await supabase
      .from("invoices")
      .select("id, invoice_email_sent, status")
      .eq("statement_run_id", run.id)
      .neq("status", "cancelled");
    if (error) throw error;

    let runFailed = 0;
    for (const invoice of invoices ?? []) {
      if (invoice.invoice_email_sent) {
        sent++;
        continue;
      }
      const result = await deliverAutomaticInvoice(supabase, invoice.id);
      if (result.ok) sent++;
      else {
        failed++;
        runFailed++;
      }
    }

    await supabase.from("statement_runs").update({
      status: runFailed > 0 ? "completed" : "sent",
    }).eq("id", run.id);
  }
  return { sent, failed };
}

async function reconcileAutomaticEmailDelivery(
  supabase: SupabaseClient,
  configId: string,
): Promise<void> {
  const { data: runs } = await supabase
    .from("statement_runs")
    .select("id")
    .eq("schedule_config_id", configId)
    .eq("triggered_by", "auto")
    .eq("auto_delivery_requested", true);
  const runIds = (runs ?? []).map((run: { id: string }) => run.id);
  if (runIds.length === 0) return;

  const { data: invoices } = await supabase
    .from("invoices")
    .select("id, provider_message_id, invoice_email_status")
    .in("statement_run_id", runIds)
    .eq("invoice_email_sent", true)
    .not("provider_message_id", "is", null);

  for (const invoice of invoices ?? []) {
    if (!invoice.provider_message_id) continue;
    if (invoice.invoice_email_status === "delivered" || invoice.invoice_email_status === "bounced") continue;
    const status = await retrieveResendEmail(invoice.provider_message_id);
    if (!status.ok || !status.lastEvent) continue;
    const event = status.lastEvent.toLowerCase();
    if (event !== "delivered" && event !== "bounced" && event !== "complained" && event !== "failed") continue;
    await supabase.from("invoices").update({
      invoice_email_status: event,
      invoice_email_error: event === "delivered" ? null : `Provider reported ${event}`,
    }).eq("id", invoice.id);
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  const auth = await assertCronOrServiceRoleAuth(req);
  if (!auth.ok) return auth.response;

  let body: Record<string, unknown> = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }

  const owner = `auto-generate-statements:${crypto.randomUUID()}`;
  const supabase = createClient(
    Deno.env.get("SUPABASE_URL")!,
    Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!,
  );

  try {
    const locked = await claimLock(supabase, owner);
    if (!locked) {
      return new Response(JSON.stringify({ message: "Statement automation already running" }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    const { data: configs, error: configError } = await supabase
      .from("statement_schedule_configs")
      .select("*")
      .eq("is_auto_generate_enabled", true)
      .neq("frequency", "manual");
    if (configError) throw configError;

    const now = new Date();
    const results: Array<Record<string, unknown>> = [];

    if (body.controlled_delivery_test === true) {
      const { runControlledStatementDeliveryTest } = await import("./lib/controlledDeliveryTest.ts");
      const testResult = await runControlledStatementDeliveryTest(supabase);
      return new Response(JSON.stringify(testResult), {
        status: testResult.ok ? 200 : 500,
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    if (body.dry_run === true) {
      for (const raw of configs ?? []) {
        const config = raw as ScheduleConfig;
        const probe = resolveStatementAutomationDecision(config, now, false);
        const already = probe.period
          ? await periodAlreadyGenerated(supabase, config, probe.period.periodStart, probe.period.periodEnd)
          : false;
        const decision = resolveStatementAutomationDecision(config, now, already);
        results.push({
          config_id: config.id,
          dry_run: true,
          reason: decision.reason,
          generation_due: decision.generationDue,
          delivery_due: decision.deliveryDue,
          period: decision.period,
          next_generation_at: decision.nextGenerationAt,
          automation_activated_at: config.automation_activated_at ?? null,
        });
      }
      results.push(await runAnnualStatementAutomation(supabase, now, true));
      return new Response(JSON.stringify({ results }), {
        headers: { ...corsHeaders, "Content-Type": "application/json" },
      });
    }

    for (const raw of configs ?? []) {
      const config = raw as ScheduleConfig;
      const probePeriodStart = resolveStatementAutomationDecision(config, now, false).period?.periodStart;
      const probePeriodEnd = resolveStatementAutomationDecision(config, now, false).period?.periodEnd;
      const already = probePeriodStart && probePeriodEnd
        ? await periodAlreadyGenerated(supabase, config, probePeriodStart, probePeriodEnd)
        : false;
      const decision = resolveStatementAutomationDecision(config, now, already);

      await supabase.from("statement_schedule_configs").update({
        last_scheduler_checked_at: now.toISOString(),
        next_run_at: decision.nextGenerationAt,
      }).eq("id", config.id);

      if (!decision.generationDue && !decision.deliveryDue) {
        await reconcileAutomaticEmailDelivery(supabase, config.id);
        await supabase.from("statement_schedule_configs").update({
          automation_health: "healthy",
          automation_error: null,
        }).eq("id", config.id);
        results.push({ config_id: config.id, status: "skipped", reason: decision.reason });
        continue;
      }

      const periodStart = decision.period!.periodStart;
      const periodEnd = decision.period!.periodEnd;

      const { data: logEntry } = await supabase
        .from("statement_schedule_run_log")
        .insert({
          schedule_config_id: config.id,
          status: "running",
          period_start: periodStart,
          period_end: periodEnd,
          region_id: config.scope_region_id,
          service_area_id: config.scope_service_area_id,
        })
        .select()
        .single();

      try {
        let totalInvoices = 0;
        let sentCount = 0;
        let failedCount = 0;

        if (decision.generationDue) {
          let regionsToProcess: Array<{ id: string; currency_code: string }> = [];
          if (config.scope_type === "region" && config.scope_region_id) {
            const { data: region } = await supabase
              .from("regions")
              .select("id, currency_code")
              .eq("id", config.scope_region_id)
              .single();
            if (region) regionsToProcess = [region];
          } else if (config.scope_type === "service_area" && config.scope_service_area_id) {
            const { data: sa } = await supabase
              .from("service_areas")
              .select("id, region_id, region:regions(id, currency_code)")
              .eq("id", config.scope_service_area_id)
              .single();
            const region = sa?.region as { id: string; currency_code: string } | null;
            if (region) regionsToProcess = [region];
          } else {
            const { data: allRegions } = await supabase
              .from("regions")
              .select("id, currency_code")
              .eq("status", "active");
            regionsToProcess = allRegions || [];
          }

          for (const region of regionsToProcess) {
            const saId = config.scope_type === "service_area" ? config.scope_service_area_id : null;
            const { data: existingRun } = await supabase
              .from("statement_runs")
              .select("id, status")
              .eq("schedule_config_id", config.id)
              .eq("triggered_by", "auto")
              .eq("region_id", region.id)
              .eq("period_start", periodStart)
              .eq("period_end", periodEnd)
              .in("status", ["completed", "sent", "generating"])
              .maybeSingle();
            if (existingRun && existingRun.status !== "generating") continue;

            const { data: run, error: runError } = existingRun
              ? { data: existingRun, error: null }
              : await supabase
                .from("statement_runs")
                .insert({
                  period_start: periodStart,
                  period_end: periodEnd,
                  region_id: region.id,
                  service_area_id: saId,
                  currency_code: region.currency_code,
                  status: "generating",
                  triggered_by: "auto",
                  schedule_config_id: config.id,
                  auto_delivery_requested: config.is_auto_send_enabled,
                })
                .select()
                .single();
            if (runError || !run) throw runError ?? new Error("statement_run_insert_failed");

            const { data: regionAreas } = await supabase
              .from("service_areas")
              .select("id")
              .eq("region_id", region.id);
            const regionAreaIds = new Set((regionAreas ?? []).map((row: { id: string }) => row.id));

            const { data: ledgerDrivers } = await supabase
              .from("driver_wallet_ledger")
              .select("driver_id, service_area_id")
              .eq("currency", region.currency_code);

            let uniqueDriverIds = [...new Set(
              (ledgerDrivers ?? [])
                .filter((row: { driver_id: string; service_area_id: string | null }) =>
                  !row.service_area_id || regionAreaIds.has(row.service_area_id)
                )
                .map((row: { driver_id: string }) => row.driver_id),
            )];

            if (saId) {
              const { data: saDrivers } = await supabase
                .from("driver_service_areas")
                .select("driver_id")
                .eq("service_area_id", saId);
              const saDriverSet = new Set((saDrivers || []).map((d: { driver_id: string }) => d.driver_id));
              uniqueDriverIds = uniqueDriverIds.filter((id) => saDriverSet.has(id));
            }

            const { data: template } = await supabase
              .from("invoice_templates")
              .select("id")
              .eq("is_default", true)
              .maybeSingle();

            let invoiceSeq = 0;
            for (const driverId of uniqueDriverIds) {
              const { data: existingInvoice } = await supabase
                .from("invoices")
                .select("id")
                .eq("driver_id", driverId)
                .eq("region_id", region.id)
                .eq("period_start", periodStart)
                .eq("period_end", periodEnd)
                .neq("status", "cancelled")
                .maybeSingle();
              if (existingInvoice) continue;

              const agg = await aggregateDriverInvoice(supabase, {
                driverId,
                periodStart,
                periodEnd,
                currencyCode: region.currency_code,
                serviceAreaId: saId,
              });
              if (
                agg.grossEarningsPence === 0 &&
                agg.bonusesPence === 0 &&
                agg.adjustmentsPence === 0 &&
                agg.netDriverEarningsPence === 0
              ) {
                continue;
              }

              const { data: invNum } = await supabase.rpc("generate_invoice_number");
              invoiceSeq++;
              const invoiceNumber = invNum || `INV-${Date.now()}-${invoiceSeq}`;
              const { data: driverRow } = await supabase
                .from("drivers")
                .select("first_name, last_name, driver_code, user_id, email")
                .eq("id", driverId)
                .maybeSingle();
              let driverDisplayName = driverRow
                ? `${driverRow.first_name ?? ""} ${driverRow.last_name ?? ""}`.trim()
                : "";
              if (!driverDisplayName && driverRow?.user_id) {
                const { data: profile } = await supabase
                  .from("profiles")
                  .select("full_name")
                  .eq("user_id", driverRow.user_id)
                  .maybeSingle();
                driverDisplayName = profile?.full_name?.trim() || "";
              }

              const { data: inv, error: invoiceError } = await supabase
                .from("invoices")
                .insert({
                  invoice_number: invoiceNumber,
                  statement_run_id: run.id,
                  driver_id: driverId,
                  driver_display_name: driverDisplayName || null,
                  driver_display_code: driverRow?.driver_code ?? null,
                  driver_display_email: driverRow?.email ?? null,
                  template_id: template?.id || null,
                  period_start: periodStart,
                  period_end: periodEnd,
                  region_id: region.id,
                  service_area_id: saId,
                  currency_code: region.currency_code,
                  gross_earnings_pence: agg.grossEarningsPence,
                  commission_pence: 0,
                  bonuses_pence: agg.bonusesPence,
                  penalties_pence: 0,
                  adjustments_pence: agg.adjustmentsPence,
                  net_earnings_pence: agg.netDriverEarningsPence,
                  completed_trips: agg.completedTripIds.size,
                  no_show_trips: 0,
                  late_cancel_trips: 0,
                  status: "draft",
                  sent_at: null,
                })
                .select()
                .single();

              if (invoiceError) {
                if (invoiceError.code === "23505") continue;
                throw invoiceError;
              }
              if (!inv) continue;

              const items = buildInvoiceItems(inv.id, agg);
              if (items.length) await supabase.from("invoice_items").insert(items);

              const pdfResult = await generateDriverInvoicePdfOnly(supabase, inv.id);
              if (!pdfResult.ok) {
                console.warn("[auto-generate-statements] pdf_generation_failed", {
                  invoiceId: inv.id,
                  error: pdfResult.error,
                });
              }
              await publishStatementToDriverAccount(supabase, inv.id);

            }

            const { data: runInvoices } = await supabase
              .from("invoices")
              .select("net_earnings_pence")
              .eq("statement_run_id", run.id)
              .neq("status", "cancelled");
            const runInvoiceCount = (runInvoices ?? []).length;
            const runTotal = (runInvoices ?? []).reduce(
              (sum: number, row: { net_earnings_pence: number | null }) => sum + (row.net_earnings_pence ?? 0),
              0,
            );

            await supabase.from("statement_runs").update({
              status: "completed",
              total_invoices: runInvoiceCount,
              total_amount_pence: runTotal,
              completed_at: new Date().toISOString(),
              auto_delivery_requested: config.is_auto_send_enabled,
            }).eq("id", run.id);

            totalInvoices += runInvoiceCount;
          }
        }

        const sendNow = config.is_auto_send_enabled && (
          decision.deliveryDue ||
          (decision.generationDue && config.send_mode !== "scheduled")
        );
        if (sendNow) {
          const delivery = await deliverPendingAutomaticStatements(supabase, config, periodStart, periodEnd);
          sentCount = delivery.sent;
          failedCount = delivery.failed;
        }

        await supabase.from("statement_schedule_configs").update({
          last_run_at: now.toISOString(),
          last_run_status: failedCount > 0 ? "partial" : "success",
          last_run_error: failedCount > 0 ? `${failedCount} statement deliveries failed` : null,
          last_run_invoice_count: totalInvoices,
          ...(sendNow
            ? {
              last_delivery_at: now.toISOString(),
              last_delivery_status: failedCount > 0 ? "partial" : "success",
              last_delivery_sent_count: sentCount,
              last_delivery_failed_count: failedCount,
            }
            : {}),
          next_run_at: resolveStatementAutomationDecision(config, now, true).nextGenerationAt,
          automation_health: failedCount > 0 ? "degraded" : "healthy",
          automation_error: failedCount > 0 ? `${failedCount} deliveries awaiting retry` : null,
        }).eq("id", config.id);

        if (logEntry) {
          await supabase.from("statement_schedule_run_log").update({
            status: failedCount > 0 ? "partial" : "success",
            completed_at: new Date().toISOString(),
            invoice_count: totalInvoices,
            sent_count: sentCount,
            failed_count: failedCount,
            delivery_status: sendNow ? (failedCount > 0 ? "partial" : "sent") : "not_requested",
          }).eq("id", logEntry.id);
        }

        results.push({
          config_id: config.id,
          invoices: totalInvoices,
          sent: sentCount,
          failed: failedCount,
          status: failedCount > 0 ? "partial" : "success",
        });
      } catch (runErr) {
        const message = runErr instanceof Error ? runErr.message : String(runErr);
        await supabase.from("statement_schedule_configs").update({
          last_run_at: now.toISOString(),
          last_run_status: "failed",
          last_run_error: message,
          automation_health: "failed",
          automation_error: message,
        }).eq("id", config.id);
        if (logEntry) {
          await supabase.from("statement_schedule_run_log").update({
            status: "failed",
            completed_at: new Date().toISOString(),
            error_message: message,
          }).eq("id", logEntry.id);
        }
        results.push({ config_id: config.id, status: "failed", error: message });
      }
    }

    results.push(await runAnnualStatementAutomation(supabase, now, false));

    return new Response(JSON.stringify({ results }), {
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return new Response(JSON.stringify({ error: message }), {
      status: 500,
      headers: { ...corsHeaders, "Content-Type": "application/json" },
    });
  } finally {
    await releaseLock(supabase, owner).catch(() => undefined);
  }
});
