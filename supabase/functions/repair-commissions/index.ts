import { serve } from "https://deno.land/std@0.168.0/http/server.ts";
import { createClient } from "npm:@supabase/supabase-js@2.57.2";
import { getDriverCommissionPct } from "../_shared/commission.ts";
import { resolveCurrencyFromTrip } from "../_shared/regionCurrency.ts";
import {
  calculateTripSettlement,
  calculateTripSettlementFromTripRow,
  SETTLEMENT_FORMULA_VERSION,
} from "../_shared/tripSettlement.ts";
import { tripBlocksDriverWalletLedgerPosting } from "../_shared/commissionWalletDeduction.ts";
import { repairMissingTripEarningNet } from '../_shared/canonicalTypedWalletPostingSSOT.ts';

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
};

/**
 * repair-commissions
 *
 * Admin-only tool that audits and repairs completed trips.
 * Writes ONLY to driver_wallet_ledger (SSOT).
 * Does NOT touch driver_ledger or trip_finance (both deprecated).
 *
 * Modes:
 *   dry_run: true  → preview corrections without writing
 *   dry_run: false → apply corrections
 */
serve(async (req) => {
  if (req.method === 'OPTIONS') {
    return new Response(null, { headers: corsHeaders });
  }

  try {
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!;
    const supabaseServiceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
    const supabase = createClient(supabaseUrl, supabaseServiceKey);

    // === Auth: verify admin ===
    const authHeader = req.headers.get('Authorization');
    if (!authHeader) {
      return new Response(JSON.stringify({ error: 'Unauthorized' }), {
        status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const token = authHeader.replace('Bearer ', '');
    const isServiceRole = token === supabaseServiceKey;

    if (!isServiceRole) {
      const { data: { user }, error: authError } = await supabase.auth.getUser(token);
      if (authError || !user) {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
          status: 401, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }

      const { data: roleData } = await supabase
        .from('user_roles').select('role')
        .eq('user_id', user.id).eq('role', 'admin').maybeSingle();

      if (!roleData) {
        return new Response(JSON.stringify({ error: 'Admin access required' }), {
          status: 403, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
    }

    const { dry_run = true, driver_id, since, until } = await req.json();

    console.log(`[repair-commissions] mode=${dry_run ? 'DRY_RUN' : 'APPLY'}, driver=${driver_id || 'all'}, since=${since || 'all'}, until=${until || 'all'}`);

    // Page through completed trips — batch size is not a hard history ceiling.
    const REPAIR_BATCH = 500;
    const trips: Array<Record<string, unknown>> = [];
    let repairCursorCompletedAt: string | null = null;
    let repairCursorId: string | null = null;
    for (;;) {
      let batchQuery = supabase
        .from('trips')
        .select('id, driver_id, service_area_id, gross_fare_pence, final_fare_pence, capture_amount_pence, airport_charge_pence, other_pass_through_charges_pence, commission_pence, driver_net_pence, payment_method, payment_status, currency_code, financial_outcome, completed_at, fare, tip_pence, tip_amount_pence, accepted_commission_percent, driver_tier_commission_percent, commission_pct, settlement_formula_version, discount_source, offer_discount_pence, voucher_discount_pence, locked_base_fare_pence, fare_snapshot_json, customer_modification_charge_pence, locked_offer_type, accepted_driver_offer_fare_pence, scheduled_booking_fee_pence, final_customer_fare_pence, platform_promotion_subsidy_pence')
        .eq('status', 'completed')
        .not('driver_id', 'is', null)
        .order('completed_at', { ascending: true })
        .order('id', { ascending: true })
        .limit(REPAIR_BATCH);

      if (driver_id) batchQuery = batchQuery.eq('driver_id', driver_id);
      if (since) batchQuery = batchQuery.gte('completed_at', since);
      if (until) batchQuery = batchQuery.lt('completed_at', until);
      if (repairCursorCompletedAt && repairCursorId) {
        batchQuery = batchQuery.or(
          `completed_at.gt.${repairCursorCompletedAt},and(completed_at.eq.${repairCursorCompletedAt},id.gt.${repairCursorId})`,
        );
      }

      const { data: batch, error: tripsError } = await batchQuery;
      if (tripsError) {
        return new Response(JSON.stringify({ error: 'Failed to fetch trips', details: tripsError.message }), {
          status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
        });
      }
      const rows = (batch ?? []) as Array<Record<string, unknown>>;
      if (rows.length === 0) break;
      trips.push(...rows);
      const last = rows[rows.length - 1]!;
      repairCursorCompletedAt = typeof last.completed_at === 'string' ? last.completed_at : null;
      repairCursorId = typeof last.id === 'string' ? last.id : null;
      if (rows.length < REPAIR_BATCH || !repairCursorCompletedAt || !repairCursorId) break;
    }

    if (trips.length === 0) {
      return new Response(JSON.stringify({ message: 'No trips found matching criteria', corrections: [] }), {
        headers: { ...corsHeaders, 'Content-Type': 'application/json' },
      });
    }

    const commissionCache: Record<string, { commission_pct: number }> = {};
    const currencyCache: Record<string, string> = {};

    const corrections: Array<Record<string, unknown>> = [];
    let totalDelta = 0;
    let walletLedgerCreated = 0;
    let currencyFixed = 0;
    let outcomeFixed = 0;

    for (const trip of trips as any[]) {
      const dId = trip.driver_id;
      const issues: string[] = [];

      // Phase 7: never repair CW trips onto driver_wallet_ledger.
      if (await tripBlocksDriverWalletLedgerPosting(supabase, trip.id)) {
        continue;
      }

      // === Resolve correct currency from Region ===
      let correctCurrency = trip.currency_code || '';
      if (trip.service_area_id) {
        if (!currencyCache[trip.service_area_id]) {
          try {
            const resolved = await resolveCurrencyFromTrip(supabase, trip.id);
            currencyCache[trip.service_area_id] = resolved.currency_code;
          } catch (e) {
            console.warn(`[repair-commissions] Currency resolution failed for trip ${trip.id}:`, e);
          }
        }
        if (currencyCache[trip.service_area_id]) {
          correctCurrency = currencyCache[trip.service_area_id];
        }
      }

      const currencyMismatch = trip.currency_code !== correctCurrency;
      if (currencyMismatch) issues.push(`currency: ${trip.currency_code} → ${correctCurrency}`);

      // === Check financial_outcome ===
      const missingOutcome = !trip.financial_outcome;
      if (missingOutcome) issues.push('missing financial_outcome');

      // Prefer snapshotted accept commission — never overwrite with live base/tier.
      const acceptedPct = Number(trip.accepted_commission_percent);
      let correctPct: number;
      if (Number.isFinite(acceptedPct) && acceptedPct > 0) {
        correctPct = acceptedPct;
      } else {
        const commissionCacheKey = `${dId}:${trip.service_area_id ?? 'unknown'}`;
        if (!commissionCache[commissionCacheKey]) {
          try {
            const pct = await getDriverCommissionPct(supabase, dId, trip.service_area_id);
            commissionCache[commissionCacheKey] = { commission_pct: pct };
          } catch {
            console.warn(`[repair-commissions] Could not get commission for driver ${dId} SA ${trip.service_area_id}, skipping`);
            continue;
          }
        }
        correctPct = commissionCache[commissionCacheKey].commission_pct;
      }
      const tipPence = Math.max(0, Number(trip.tip_pence ?? trip.tip_amount_pence ?? 0));
      const airportPence = Math.max(0, Number(trip.airport_charge_pence ?? 0));
      const finalFare = Math.max(
        0,
        Number(trip.capture_amount_pence ?? 0) > 0
          ? Math.max(0, Number(trip.capture_amount_pence) - tipPence)
          : Number(trip.final_fare_pence || trip.gross_fare_pence || 0),
      );
      // Prefer trip-row SSOT so global_offer / personal_voucher stay ONECAB-funded
      // (pre-promotion commissionable). Payable-only settle would cut driver_net.
      const fromRow = calculateTripSettlementFromTripRow(
        {
          ...trip,
          final_fare_pence: finalFare,
          capture_amount_pence: Number(trip.capture_amount_pence ?? 0) || finalFare,
          tip_pence: tipPence,
          tip_amount_pence: tipPence,
          airport_charge_pence: airportPence,
          accepted_commission_percent: correctPct,
          driver_tier_commission_percent: correctPct,
          commission_pct: correctPct,
        },
        0,
        { provider_fee_confirmed: true },
      );
      const promoSrc = String(trip.discount_source ?? '');
      const isPromotedTrip = promoSrc === 'global_offer' || promoSrc === 'personal_voucher';
      // Permanent: automated repair must NEVER retrospectively recalculate promoted
      // completed trips (historical settlements / wallet / payouts stay frozen).
      if (isPromotedTrip) {
        issues.push('promoted_trip_money_frozen: skipped money rewrite');
      }
      const promoEvidenceMissing = !fromRow && isPromotedTrip;
      if (promoEvidenceMissing) {
        issues.push('promo_settlement_evidence_missing: skipped money rewrite');
      }
      const skipMoneyRewrite = isPromotedTrip;
      const settlement = skipMoneyRewrite
        ? null
        : (fromRow ?? calculateTripSettlement({
          final_fare_pence: finalFare,
          airport_charge_pence: airportPence,
          tips_pence: tipPence,
          driver_tier_commission_percent: correctPct,
          provider_fee_pence: 0,
        }));
      const correctCommission = settlement?.commission_pence ?? (trip.commission_pence || 0);
      const correctNet = settlement?.driver_net_pence ?? (trip.driver_net_pence || 0);
      const oldCommission = trip.commission_pence || 0;
      const oldDriverNet = trip.driver_net_pence || 0;
      const commissionDelta = settlement && !skipMoneyRewrite
        ? correctCommission - oldCommission
        : 0;

      if (settlement && !skipMoneyRewrite) {
        if (commissionDelta !== 0) issues.push(`commission: ${oldCommission} → ${correctCommission}`);
        if (oldDriverNet !== correctNet) issues.push(`driver_net: ${oldDriverNet} → ${correctNet}`);
        if (String(trip.settlement_formula_version ?? '') !== SETTLEMENT_FORMULA_VERSION) {
          issues.push(`formula_version: ${trip.settlement_formula_version ?? 'null'} → ${SETTLEMENT_FORMULA_VERSION}`);
        }
      }

      // === Check for missing driver_wallet_ledger entries (SSOT) ===
      const { data: existingWalletEntries } = await supabase
        .from('driver_wallet_ledger')
        .select('id, type')
        .eq('related_trip_id', trip.id)
        .in('type', ['TRIP_EARNING_NET', 'PLATFORM_COMMISSION']);

      const walletTypes = new Set((existingWalletEntries || []).map(e => e.type));
      const missingWalletEntries: string[] = [];

      if (!skipMoneyRewrite) {
        if (!walletTypes.has('TRIP_EARNING_NET') && correctNet > 0) missingWalletEntries.push('TRIP_EARNING_NET');
        if (!walletTypes.has('PLATFORM_COMMISSION') && correctCommission > 0) missingWalletEntries.push('PLATFORM_COMMISSION');
      }

      if (missingWalletEntries.length > 0) issues.push(`missing wallet_ledger: ${missingWalletEntries.join(', ')}`);

      // Skip if nothing to fix
      if (issues.length === 0) continue;

      corrections.push({
        trip_id: trip.id,
        driver_id: dId,
        gross_fare_pence: settlement?.commissionable_fare_pence ?? null,
        old_commission_pence: oldCommission,
        correct_commission_pence: correctCommission,
        correct_driver_net_pence: correctNet,
        commission_pct: correctPct,
        formula_version: SETTLEMENT_FORMULA_VERSION,
        delta_pence: commissionDelta,
        payment_method: trip.payment_method,
        completed_at: trip.completed_at,
        issues,
      });

      totalDelta += commissionDelta;

      // === Apply corrections ===
      if (!dry_run) {
        // 1. Update trip record (money only when settlement SSOT is authoritative)
        const tripUpdate: Record<string, unknown> = {
          updated_at: new Date().toISOString(),
        };
        if (settlement && !skipMoneyRewrite) {
          tripUpdate.commission_pence = correctCommission;
          tripUpdate.driver_net_pence = correctNet;
          tripUpdate.commissionable_fare_pence = settlement.commissionable_fare_pence;
          tripUpdate.commission_pct = correctPct;
          tripUpdate.driver_tier_commission_percent = correctPct;
          tripUpdate.settlement_formula_version = SETTLEMENT_FORMULA_VERSION;
        }

        if (missingOutcome) {
          tripUpdate.financial_outcome = 'COMPLETED';
          outcomeFixed++;
        }
        if (currencyMismatch) {
          tripUpdate.currency_code = correctCurrency;
          currencyFixed++;
        }

        await supabase.from('trips').update(tripUpdate).eq('id', trip.id);

        // 2. Backfill missing driver_wallet_ledger entries
        for (const missingType of missingWalletEntries) {
          let amount = 0;
          let desc = '';

          switch (missingType) {
            case 'TRIP_EARNING_NET':
              amount = correctNet;
              desc = 'Trip earnings net (repaired)';
              break;
            case 'PLATFORM_COMMISSION':
              amount = correctCommission;
              desc = 'Platform commission (repaired)';
              break;
          }

          if (missingType === 'TRIP_EARNING_NET') {
            try {
              const repaired = await repairMissingTripEarningNet(supabase, {
                driverId: dId,
                tripId: trip.id,
                driverNetPence: correctNet,
                currency: correctCurrency,
              });
              if (repaired.credited) walletLedgerCreated++;
            } catch (repairErr) {
              console.error(`[repair-commissions] wallet repair error for ${trip.id}:`, repairErr);
            }
            continue;
          }

          const { error: insertErr } = await supabase.from('driver_wallet_ledger').insert({
            driver_id: dId,
            related_trip_id: trip.id,
            type: missingType,
            amount_pence: amount,
            currency: correctCurrency,
            description: desc,
          });

          if (insertErr) {
            console.error(`[repair-commissions] wallet_ledger insert error for ${trip.id}/${missingType}:`, insertErr);
          } else {
            walletLedgerCreated++;
          }
        }
      }
    }

    console.log(`[repair-commissions] Found ${corrections.length} issues in ${trips.length} trips`);

    return new Response(JSON.stringify({
      mode: dry_run ? 'dry_run' : 'applied',
      total_trips_checked: trips.length,
      corrections_count: corrections.length,
      total_commission_delta_pence: totalDelta,
      wallet_ledger_entries_created: dry_run ? 'N/A (dry run)' : walletLedgerCreated,
      currency_codes_fixed: dry_run ? 'N/A (dry run)' : currencyFixed,
      financial_outcomes_fixed: dry_run ? 'N/A (dry run)' : outcomeFixed,
      corrections,
    }), {
      headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  } catch (error) {
    console.error('[repair-commissions] Error:', error);
    return new Response(JSON.stringify({ error: (error as Error).message }), {
      status: 500, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });
  }
});
