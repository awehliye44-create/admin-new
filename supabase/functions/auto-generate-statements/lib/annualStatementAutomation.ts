import type { SupabaseClient } from "npm:@supabase/supabase-js@2.57.2";
import { aggregateDriverInvoice, buildInvoiceItems } from "../../_shared/driverInvoiceAggregation.ts";
import { generateDriverInvoicePdfOnly, sendDriverInvoiceEmail } from "../../_shared/driverInvoiceService.ts";
import {
  resolveAnnualStatementAutomationDecision,
  type AnnualStatementScheduleInput,
} from "../../_shared/annualStatementScheduleSSOT.ts";
import { publishStatementToDriverAccount } from "./publishStatementToDriverAccount.ts";

type AnnualConfig = AnnualStatementScheduleInput & {
  id: string;
  last_run_invoice_count?: number | null;
};

async function annualPeriodAlreadyGenerated(
  supabase: SupabaseClient,
  periodStart: string,
  periodEnd: string,
): Promise<boolean> {
  const { data: regions, error: regionError } = await supabase
    .from("regions")
    .select("id")
    .eq("status", "active");
  if (regionError) throw regionError;
  const regionIds = (regions ?? []).map((region: { id: string }) => region.id);
  if (regionIds.length === 0) return false;

  const { data, error } = await supabase
    .from("statement_runs")
    .select("region_id, status")
    .eq("triggered_by", "auto_annual")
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

async function publishPeriodStatements(
  supabase: SupabaseClient,
  periodStart: string,
  periodEnd: string,
): Promise<void> {
  const { data: invoices, error } = await supabase
    .from("invoices")
    .select("id")
    .eq("period_start", periodStart)
    .eq("period_end", periodEnd)
    .not("driver_id", "is", null)
    .neq("status", "cancelled");
  if (error) throw error;
  for (const invoice of invoices ?? []) {
    await publishStatementToDriverAccount(supabase, invoice.id);
  }
}

async function emailAnnualRunInvoices(
  supabase: SupabaseClient,
  periodStart: string,
  periodEnd: string,
): Promise<{ sent: number; failed: number }> {
  const { data: runs, error: runError } = await supabase
    .from("statement_runs")
    .select("id")
    .eq("triggered_by", "auto_annual")
    .eq("period_start", periodStart)
    .eq("period_end", periodEnd);
  if (runError) throw runError;
  const runIds = (runs ?? []).map((run: { id: string }) => run.id);
  if (runIds.length === 0) return { sent: 0, failed: 0 };

  const { data: invoices, error } = await supabase
    .from("invoices")
    .select("id, pdf_storage_path, invoice_email_sent, provider_message_id")
    .in("statement_run_id", runIds);
  if (error) throw error;

  let sent = 0;
  let failed = 0;
  for (const invoice of invoices ?? []) {
    if (invoice.invoice_email_sent || invoice.provider_message_id) {
      sent++;
      continue;
    }
    if (!invoice.pdf_storage_path) {
      const pdf = await generateDriverInvoicePdfOnly(supabase, invoice.id);
      if (!pdf.ok) {
        failed++;
        continue;
      }
    }
    const published = await publishStatementToDriverAccount(supabase, invoice.id);
    if (!published.ok) {
      failed++;
      continue;
    }
    const emailed = await sendDriverInvoiceEmail(supabase, invoice.id, false);
    if (emailed.ok) sent++;
    else failed++;
  }
  return { sent, failed };
}

async function generateAnnualPeriod(
  supabase: SupabaseClient,
  periodStart: string,
  periodEnd: string,
): Promise<number> {
  const { data: regions, error: regionError } = await supabase
    .from("regions")
    .select("id, currency_code")
    .eq("status", "active");
  if (regionError) throw regionError;

  let created = 0;
  for (const region of regions ?? []) {
    const { data: existingRun } = await supabase
      .from("statement_runs")
      .select("id, status")
      .eq("triggered_by", "auto_annual")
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
          currency_code: region.currency_code,
          status: "generating",
          triggered_by: "auto_annual",
          auto_delivery_requested: false,
        })
        .select()
        .single();
    if (runError || !run) throw runError ?? new Error("annual_statement_run_insert_failed");

    const { data: regionAreas } = await supabase
      .from("service_areas")
      .select("id")
      .eq("region_id", region.id);
    const regionAreaIds = new Set((regionAreas ?? []).map((row: { id: string }) => row.id));
    const { data: ledgerDrivers } = await supabase
      .from("driver_wallet_ledger")
      .select("driver_id, service_area_id")
      .eq("currency", region.currency_code);
    const uniqueDriverIds = [...new Set(
      (ledgerDrivers ?? [])
        .filter((row: { driver_id: string; service_area_id: string | null }) =>
          !row.service_area_id || regionAreaIds.has(row.service_area_id)
        )
        .map((row: { driver_id: string }) => row.driver_id),
    )];

    const { data: template } = await supabase
      .from("invoice_templates")
      .select("id")
      .eq("is_default", true)
      .maybeSingle();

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
      const { data: driverRow } = await supabase
        .from("drivers")
        .select("first_name, last_name, driver_code, email")
        .eq("id", driverId)
        .maybeSingle();
      const driverDisplayName = driverRow
        ? `${driverRow.first_name ?? ""} ${driverRow.last_name ?? ""}`.trim()
        : "";

      const { data: inv, error: invoiceError } = await supabase
        .from("invoices")
        .insert({
          invoice_number: invNum || `INV-${Date.now()}`,
          statement_run_id: run.id,
          driver_id: driverId,
          driver_display_name: driverDisplayName || null,
          driver_display_code: driverRow?.driver_code ?? null,
          driver_display_email: driverRow?.email ?? null,
          template_id: template?.id || null,
          period_start: periodStart,
          period_end: periodEnd,
          region_id: region.id,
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
      const pdf = await generateDriverInvoicePdfOnly(supabase, inv.id);
      if (!pdf.ok) {
        console.warn("[annual-statements] pdf_generation_failed", { invoiceId: inv.id, error: pdf.error });
      }
      await publishStatementToDriverAccount(supabase, inv.id);
      created++;
    }

    const { data: runInvoices } = await supabase
      .from("invoices")
      .select("net_earnings_pence")
      .eq("statement_run_id", run.id)
      .neq("status", "cancelled");
    const total = (runInvoices ?? []).reduce(
      (sum: number, row: { net_earnings_pence: number | null }) => sum + (row.net_earnings_pence ?? 0),
      0,
    );
    await supabase.from("statement_runs").update({
      status: "completed",
      total_invoices: (runInvoices ?? []).length,
      total_amount_pence: total,
      completed_at: new Date().toISOString(),
    }).eq("id", run.id);
  }
  return created;
}

export async function runAnnualStatementAutomation(
  supabase: SupabaseClient,
  now: Date,
  dryRun: boolean,
): Promise<Record<string, unknown>> {
  const { data: config, error } = await supabase
    .from("annual_statement_schedule_configs")
    .select("*")
    .order("created_at", { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error) throw error;
  if (!config) return { annual: true, status: "skipped", reason: "config_missing" };

  const annualConfig = config as AnnualConfig;
  const probe = resolveAnnualStatementAutomationDecision(annualConfig, now, false);
  const already = probe.period
    ? await annualPeriodAlreadyGenerated(supabase, probe.period.periodStart, probe.period.periodEnd)
    : false;
  const decision = resolveAnnualStatementAutomationDecision(annualConfig, now, already);

  if (dryRun) {
    return {
      annual: true,
      dry_run: true,
      config_id: annualConfig.id,
      reason: decision.reason,
      generation_due: decision.generationDue,
      delivery_due: decision.deliveryDue,
      period: decision.period,
      next_generation_at: decision.nextGenerationAt,
      automation_activated_at: annualConfig.automation_activated_at ?? null,
    };
  }

  await supabase.from("annual_statement_schedule_configs").update({
    last_scheduler_checked_at: now.toISOString(),
    next_run_at: decision.nextGenerationAt,
  }).eq("id", annualConfig.id);

  if (!decision.generationDue && !decision.deliveryDue) {
    await supabase.from("annual_statement_schedule_configs").update({
      automation_health: decision.reason === "auto_generate_disabled" ? "disabled" : "healthy",
      automation_error: null,
    }).eq("id", annualConfig.id);
    return { annual: true, config_id: annualConfig.id, status: "skipped", reason: decision.reason };
  }

  const periodStart = decision.period!.periodStart;
  const periodEnd = decision.period!.periodEnd;
  try {
    if (decision.generationDue) {
      await generateAnnualPeriod(supabase, periodStart, periodEnd);
      await publishPeriodStatements(supabase, periodStart, periodEnd);
    }
    const { count: invoiceCount } = await supabase
      .from("invoices")
      .select("id", { count: "exact", head: true })
      .eq("period_start", periodStart)
      .eq("period_end", periodEnd)
      .neq("status", "cancelled");

    let sent = 0;
    let failed = 0;
    const sendNow = annualConfig.is_auto_send_enabled && (decision.generationDue || decision.deliveryDue);
    if (sendNow) {
      const delivery = await emailAnnualRunInvoices(supabase, periodStart, periodEnd);
      sent = delivery.sent;
      failed = delivery.failed;
    }

    await supabase.from("annual_statement_schedule_configs").update({
      last_run_at: now.toISOString(),
      last_run_status: failed > 0 ? "partial" : "success",
      last_run_error: failed > 0 ? `${failed} annual statement emails failed` : null,
      last_run_invoice_count: invoiceCount ?? 0,
      last_delivery_at: sendNow ? now.toISOString() : null,
      last_delivery_status: sendNow ? (failed > 0 ? "partial" : "success") : null,
      last_delivery_sent_count: sendNow ? sent : null,
      last_delivery_failed_count: sendNow ? failed : null,
      next_run_at: resolveAnnualStatementAutomationDecision(annualConfig, now, true).nextGenerationAt,
      automation_health: failed > 0 ? "degraded" : "healthy",
      automation_error: failed > 0 ? `${failed} annual emails awaiting retry` : null,
    }).eq("id", annualConfig.id);

    return {
      annual: true,
      config_id: annualConfig.id,
      status: failed > 0 ? "partial" : "success",
      invoices: invoiceCount,
      sent,
      failed,
      period: decision.period,
    };
  } catch (runErr) {
    const message = runErr instanceof Error ? runErr.message : String(runErr);
    await supabase.from("annual_statement_schedule_configs").update({
      last_run_at: now.toISOString(),
      last_run_status: "failed",
      last_run_error: message,
      automation_health: "failed",
      automation_error: message,
    }).eq("id", annualConfig.id);
    return { annual: true, config_id: annualConfig.id, status: "failed", error: message };
  }
}
