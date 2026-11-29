/**
 * #CUST-PAY-1 — prevent_authorised_session_client_cancel must allow
 * provider-confirmed terminal-negative advances while blocking naive
 * client cancel of AUTHORISED/COMPLETED holds.
 *
 * If this fails, fix the migration/function — never delete or soften the lock.
 *
 * Run: deno test --allow-read --no-check \
 *   supabase/tests/_shared/custPay1PreventAuthorisedClientCancelLock.test.ts
 */
import {
  assert,
  assertStringIncludes,
} from "https://deno.land/std@0.224.0/assert/mod.ts";

const MIG = await Deno.readTextFile(
  new URL(
    "../../migrations/20270305310000_cust_pay1_allow_provider_authorised_cancel.sql",
    import.meta.url,
  ),
);
const ORIG = await Deno.readTextFile(
  new URL(
    "../../migrations/20260716160506_2450eb67-07dd-4be6-b171-5e3a23ed1d51.sql",
    import.meta.url,
  ),
);

Deno.test("migration identity is unique and named for CUST-PAY-1", () => {
  assertStringIncludes(
    MIG,
    "20270305310000_cust_pay1_allow_provider_authorised_cancel",
  );
  assertStringIncludes(MIG, "CREATE OR REPLACE FUNCTION public.prevent_authorised_session_client_cancel()");
});

Deno.test("provider terminal-negative NEW.provider_state is explicitly allowed", () => {
  assertStringIncludes(MIG, "CANCELLED");
  assertStringIncludes(MIG, "CANCELED");
  assertStringIncludes(MIG, "FAILED");
  assertStringIncludes(MIG, "DECLINED");
  assertStringIncludes(MIG, "EXPIRED");
  assertStringIncludes(
    MIG,
    "UPPER(COALESCE(NEW.provider_state, '')) NOT IN (",
  );
});

Deno.test("naive client cancel of AUTHORISED/COMPLETED still raises PAYMENT_GATE", () => {
  assertStringIncludes(
    MIG,
    "PAYMENT_GATE_NOT_SATISFIED: cannot client-cancel provider-authorised session",
  );
  assertStringIncludes(
    MIG,
    "UPPER(COALESCE(OLD.provider_state, '')) IN ('AUTHORISED','AUTHORIZED','COMPLETED')",
  );
  assertStringIncludes(MIG, "NEW.status::text = 'cancelled'");
});

Deno.test("original trigger still exists; this migration only replaces the function body", () => {
  assertStringIncludes(ORIG, "trg_prevent_authorised_session_client_cancel");
  assertStringIncludes(ORIG, "BEFORE UPDATE OF status ON public.payment_sessions");
  // Corrected body must NOT use COALESCE(OLD, NEW) which blocked provider-same-row cancel.
  assert(
    !/COALESCE\(OLD\.provider_state,\s*NEW\.provider_state/i.test(MIG),
    "must not fall back to NEW.provider_state when evaluating OLD AUTHORISED gate",
  );
});
