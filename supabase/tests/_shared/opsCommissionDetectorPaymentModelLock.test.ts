// Lock: ops_detect_missing_commissions follows the canonical payment-model SSOT (D2, 2026-12-07).
// PLATFORM_COLLECTED commission evidence = trips.commission_pence + exactly one TRIP_EARNING_NET ledger row;
// DRIVER_COLLECTED evidence = COMMISSION_DEDUCTION or CASH_COMMISSION_DEBT / PLATFORM_COMMISSION. The detector must
// never expect `payments.commission_amount_pence` rows for card trips again, must not alert on uncaptured trips,
// and must keep detecting genuinely missing, duplicate and incorrect commissions.
// If this fails, fix the migration — never soften the lock.
import { assert, assertEquals, assertMatch, assertNotMatch } from "https://deno.land/std@0.224.0/assert/mod.ts";

const root = new URL("../../../", import.meta.url).pathname;
const read = (p: string) => Deno.readTextFileSync(root + p);

const mig = read("supabase/migrations/20270310192000_ops_detect_missing_commissions_payment_model_ssot.sql");
const res = read("supabase/migrations/20270310193000_ops_commission_false_positive_resolution.sql");

// ---------------------------------------------------------------------------------------------------------------
// Source lock on the SQL
// ---------------------------------------------------------------------------------------------------------------
Deno.test("classifier exists and is read-only / service-role only", () => {
  assertMatch(mig, /CREATE OR REPLACE FUNCTION public\.ops_classify_trip_commission\(p_trip_id uuid\)/);
  assertMatch(mig, /STABLE/);
  assertMatch(mig, /REVOKE ALL ON FUNCTION public\.ops_classify_trip_commission\(uuid\) FROM PUBLIC, anon, authenticated;/);
  assertMatch(mig, /GRANT EXECUTE ON FUNCTION public\.ops_classify_trip_commission\(uuid\) TO service_role;/);
  // detection only — the migration never writes financial tables
  assertNotMatch(mig, /UPDATE public\.(trips|payments|payment_sessions|driver_wallet_ledger|driver_commission_wallet_ledger)/i);
  assertNotMatch(mig, /INSERT INTO public\.(trips|payments|payment_sessions|driver_wallet_ledger|driver_commission_wallet_ledger)/i);
  assertNotMatch(mig, /DELETE FROM/i);
});

Deno.test("platform-collected evidence is trips.commission_pence + TRIP_EARNING_NET, never payments rows", () => {
  assertMatch(mig, /l\.type = 'TRIP_EARNING_NET'/);
  assertMatch(mig, /'ssot', 'trips\.commission_pence \+ driver_wallet_ledger\.TRIP_EARNING_NET'/);
  assertNotMatch(mig, /FROM public\.payments\b/);
  assertNotMatch(mig, /p\.commission_amount_pence/);
  // uncaptured trips are not commission defects
  assertMatch(mig, /NOT IN \('captured', 'partially_refunded', 'refunded', 'paid', 'succeeded'\)/);
  assertMatch(mig, /v_class := 'awaiting_capture'/);
  // genuine defects stay detectable
  assertMatch(mig, /ELSIF v_net_count > 1 THEN\s+v_class := 'duplicate'/);
  assertMatch(mig, /ELSIF v_net_count = 0 OR v_comm <= 0 THEN\s+v_class := 'missing'/);
  assertMatch(mig, /t\.payment_status = 'captured' AND v_comm \+ v_net_sum <> v_gross THEN\s+(--[^\n]*\n\s+)*v_class := 'incorrect'/);
});

Deno.test("driver-collected evidence is COMMISSION_DEDUCTION or CASH_COMMISSION_DEBT / PLATFORM_COMMISSION", () => {
  assertMatch(mig, /w\.entry_type = 'COMMISSION_DEDUCTION'/);
  assertMatch(mig, /l\.type = 'CASH_COMMISSION_DEBT' AND l\.amount_pence <> 0/);
  assertMatch(mig, /l\.type IN \('PLATFORM_COMMISSION', 'COMPANY_COMMISSION'\)/);
  assertMatch(mig, /v_cw_count = 0 AND v_cash_debt_count = 0 AND v_legacy_comm_count = 0 THEN\s+v_class := 'missing'/);
  assertMatch(mig, /v_cw_count > 1 OR v_cash_debt_count > 1 THEN\s+v_class := 'duplicate'/);
  assertMatch(mig, /'DRIVER_COLLECTED_COMMISSION_WALLET'/);
});

Deno.test("detector keeps its signature, 24h window, one open event per trip/type, and emits typed events", () => {
  assertMatch(mig, /CREATE OR REPLACE FUNCTION public\.ops_detect_missing_commissions\(\)\s+RETURNS int/);
  assertMatch(mig, /t\.completed_at > now\(\) - interval '24 hours'/);
  assertMatch(mig, /IF c\.classification NOT IN \('missing', 'duplicate', 'incorrect'\) THEN\s+CONTINUE;/);
  assertMatch(mig, /v_event_type := 'commission_' \|\| c\.classification;/);
  assertMatch(mig, /WHEN 'incorrect' THEN 'high' ELSE 'critical'/);
  assertMatch(mig, /oe\.event_type = v_event_type\s+AND oe\.resolved = false/);
  assertMatch(mig, /'detector_version', 'payment_model_ssot_2026-12-07'/);
});

Deno.test("false-positive resolution is evidence-gated and preserves audit history", () => {
  assertMatch(res, /CROSS JOIN LATERAL public\.ops_classify_trip_commission\(a\.related_trip_id\) c/);
  assertMatch(res, /AND c\.classification = 'ok'/);
  assertMatch(res, /a\.fingerprint LIKE 'commission_missing:%'/);
  assertMatch(res, /'resolution', 'false_positive'/);
  assertMatch(res, /'resolved_by_migration', '20270310193000'/);
  assertMatch(res, /'annotated_by_migration', '20270310193000'/);
  assertNotMatch(res, /DELETE FROM/i);
  assertNotMatch(res, /UPDATE public\.(trips|payments|payment_sessions|driver_wallet_ledger|driver_commission_wallet_ledger)/i);
  // no hard-coded alert ids
  assertNotMatch(res, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/);
});

// ---------------------------------------------------------------------------------------------------------------
// Behavioural mirror of the SQL rules (kept identical to the migration; the source lock above pins the SQL).
// ---------------------------------------------------------------------------------------------------------------
type TripFixture = {
  status: string;
  payment_status: string | null;
  payment_method: string | null;
  financial_model: string | null;
  gross_fare_pence: number | null;
  final_fare_pence: number | null;
  commission_pence: number | null;
  ledger: { type: string; amount_pence: number }[];
  cwLedger: { entry_type: string }[];
};

type Classification = "ok" | "missing" | "duplicate" | "incorrect" | "awaiting_capture" | "not_applicable";

const CAPTURED = new Set(["captured", "partially_refunded", "refunded", "paid", "succeeded"]);

function classify(t: TripFixture): { classification: Classification; model: "platform_collected" | "driver_collected" } {
  const gross = t.gross_fare_pence ?? t.final_fare_pence ?? 0;
  const comm = t.commission_pence ?? 0;
  const model =
    t.financial_model === "DRIVER_COLLECTED_COMMISSION_WALLET" || (t.payment_method ?? "").toUpperCase() === "CASH"
      ? "driver_collected"
      : "platform_collected";
  if (t.status !== "completed" || gross <= 0) return { classification: "not_applicable", model };
  if (model === "platform_collected") {
    const net = t.ledger.filter((l) => l.type === "TRIP_EARNING_NET");
    const netSum = net.reduce((s, l) => s + l.amount_pence, 0);
    if (!CAPTURED.has(t.payment_status ?? "")) return { classification: "awaiting_capture", model };
    if (net.length > 1) return { classification: "duplicate", model };
    if (net.length === 0 || comm <= 0) return { classification: "missing", model };
    if (t.payment_status === "captured" && comm + netSum !== gross) return { classification: "incorrect", model };
    return { classification: "ok", model };
  }
  const cw = t.cwLedger.filter((w) => w.entry_type === "COMMISSION_DEDUCTION").length;
  const debt = t.ledger.filter((l) => l.type === "CASH_COMMISSION_DEBT" && l.amount_pence !== 0).length;
  const legacy = t.ledger.filter(
    (l) => (l.type === "PLATFORM_COMMISSION" || l.type === "COMPANY_COMMISSION") && l.amount_pence !== 0,
  ).length;
  if (cw > 1 || debt > 1) return { classification: "duplicate", model };
  if (cw === 0 && debt === 0 && legacy === 0) return { classification: "missing", model };
  return { classification: "ok", model };
}

const card = (over: Partial<TripFixture> = {}): TripFixture => ({
  status: "completed",
  payment_status: "captured",
  payment_method: "card",
  financial_model: "PLATFORM_COLLECTED",
  gross_fare_pence: 500,
  final_fare_pence: 500,
  commission_pence: 75,
  ledger: [
    { type: "TRIP_EARNING_PENDING", amount_pence: 425 },
    { type: "TRIP_EARNING_PENDING_RELEASE", amount_pence: -425 },
    { type: "TRIP_EARNING_NET", amount_pence: 425 },
  ],
  cwLedger: [],
  ...over,
});

const cash = (over: Partial<TripFixture> = {}): TripFixture => ({
  status: "completed",
  payment_status: "collected_cash",
  payment_method: "cash",
  financial_model: "DRIVER_COLLECTED_COMMISSION_WALLET",
  gross_fare_pence: 453,
  final_fare_pence: 453,
  commission_pence: 68,
  ledger: [
    { type: "CASH_TRIP_EARNING", amount_pence: 453 },
    { type: "CASH_COMMISSION_DEBT", amount_pence: -68 },
  ],
  cwLedger: [],
  ...over,
});

Deno.test("positive: canonical captured card trip (MK-261207-001 shape) is ok — no payments row, no PLATFORM_COMMISSION", () => {
  assertEquals(classify(card()).classification, "ok");
  // Apple Pay / Google Pay follow the same platform-collected rule
  assertEquals(classify(card({ payment_method: "apple_pay" })).classification, "ok");
  assertEquals(classify(card({ payment_method: "google_pay" })).classification, "ok");
  // informational PLATFORM_COMMISSION rows do not change the verdict
  assertEquals(
    classify(card({ ledger: [...card().ledger, { type: "PLATFORM_COMMISSION", amount_pence: 75 }] })).classification,
    "ok",
  );
  // tips are credited separately and never break the fare identity
  assertEquals(
    classify(card({ ledger: [...card().ledger, { type: "DRIVER_TIP_CREDIT", amount_pence: 200 }] })).classification,
    "ok",
  );
});

Deno.test("negative: genuinely missing commission on a captured card trip is still detected", () => {
  assertEquals(classify(card({ ledger: [] })).classification, "missing");
  assertEquals(
    classify(card({ ledger: [{ type: "TRIP_EARNING_PENDING", amount_pence: 425 }] })).classification,
    "missing",
  );
  assertEquals(classify(card({ commission_pence: 0 })).classification, "missing");
  assertEquals(classify(card({ commission_pence: null })).classification, "missing");
});

Deno.test("negative: duplicate entitlement rows are detected", () => {
  const dup = card({
    ledger: [
      { type: "TRIP_EARNING_NET", amount_pence: 425 },
      { type: "TRIP_EARNING_NET", amount_pence: 425 },
    ],
  });
  assertEquals(classify(dup).classification, "duplicate");
});

Deno.test("negative: incorrect split (commission + entitlement != fare) is detected on captured trips only", () => {
  assertEquals(classify(card({ commission_pence: 50 })).classification, "incorrect");
  assertEquals(classify(card({ ledger: [{ type: "TRIP_EARNING_NET", amount_pence: 400 }] })).classification, "incorrect");
  // refund-adjusted trips: evidence rows still required, arithmetic skipped
  assertEquals(classify(card({ payment_status: "partially_refunded", commission_pence: 50 })).classification, "ok");
  assertEquals(classify(card({ payment_status: "partially_refunded", ledger: [] })).classification, "missing");
});

Deno.test("uncaptured completed card trips are awaiting_capture, not commission defects", () => {
  for (const ps of ["authorized", "canceled", "recovery_required", "released", "pending", null]) {
    assertEquals(classify(card({ payment_status: ps, ledger: [], commission_pence: 0 })).classification, "awaiting_capture");
  }
});

Deno.test("not applicable: non-completed or zero-fare trips", () => {
  assertEquals(classify(card({ status: "cancelled" })).classification, "not_applicable");
  assertEquals(classify(card({ gross_fare_pence: null, final_fare_pence: null })).classification, "not_applicable");
  assertEquals(classify(card({ gross_fare_pence: 0, final_fare_pence: 0 })).classification, "not_applicable");
});

Deno.test("driver-collected (cash): debt / deduction evidence is ok, none is missing, duplicates detected", () => {
  assertEquals(classify(cash()).classification, "ok");
  assertEquals(classify(cash({ ledger: [], cwLedger: [{ entry_type: "COMMISSION_DEDUCTION" }] })).classification, "ok");
  assertEquals(
    classify(cash({ ledger: [{ type: "PLATFORM_COMMISSION", amount_pence: 68 }] })).classification,
    "ok",
  );
  // BAN-260806 shape: cash collected, nothing posted anywhere
  assertEquals(classify(cash({ ledger: [{ type: "CASH_TRIP_EARNING", amount_pence: 453 }], commission_pence: 0 })).classification, "missing");
  assertEquals(classify(cash({ ledger: [] })).classification, "missing");
  assertEquals(
    classify(cash({ ledger: [{ type: "CASH_COMMISSION_DEBT", amount_pence: -68 }, { type: "CASH_COMMISSION_DEBT", amount_pence: -68 }] }))
      .classification,
    "duplicate",
  );
  assertEquals(classify(cash({ cwLedger: [{ entry_type: "COMMISSION_DEDUCTION" }, { entry_type: "COMMISSION_DEDUCTION" }] })).classification, "duplicate");
  // TRIP_EARNING_NET is never evidence for this model
  assertEquals(classify(cash({ ledger: [{ type: "TRIP_EARNING_NET", amount_pence: 385 }] })).classification, "missing");
  // model resolves from financial_model or cash payment method
  assertEquals(classify(cash({ financial_model: null })).model, "driver_collected");
  assertEquals(classify(cash({ financial_model: null, payment_method: "card" })).model, "platform_collected");
});

Deno.test("mirror stays aligned with the SQL constants", () => {
  for (const s of CAPTURED) assert(mig.includes(`'${s}'`), `SQL must list ${s} as a captured status`);
  assert(mig.includes("'TRIP_EARNING_NET'"));
  assert(mig.includes("'COMMISSION_DEDUCTION'"));
  assert(mig.includes("'CASH_COMMISSION_DEBT'"));
});
