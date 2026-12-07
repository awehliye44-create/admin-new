/**
 * Invoice payment-gate block state: bounded revalidation + targeted recovery.
 *
 * Pure helpers consumed by the handler (tripInvoice.ts payment_gate branch) and
 * the sweep (sweep-pending-trip-invoices). Columns: migration 20270310180000.
 *
 *  - Never terminal: every block schedules a next check (15 m → 1 h → 6 h → 24 h cap).
 *  - Never `invoice_email_status`: that column describes email delivery only.
 *  - Cleared the moment the payment state becomes invoice-eligible, so a
 *    refund / re-capture / fare correction unblocks on the next bounded check.
 */

export const INVOICE_BLOCK_STATE_PAYMENT_GATE = "payment_gate" as const;

/** Bounded backoff — never terminal. attempts is the value AFTER this check. */
export function invoiceBlockNextCheckAt(attempts: number, now: Date): Date {
  const a = Math.max(1, Math.floor(attempts));
  const minutes = a <= 1 ? 15 : a === 2 ? 60 : a === 3 ? 6 * 60 : 24 * 60;
  return new Date(now.getTime() + minutes * 60_000);
}

export interface InvoiceBlockPrev {
  invoice_payment_block_state?: string | null;
  invoice_payment_block_first_at?: string | null;
  invoice_payment_block_attempts?: number | null;
}

export interface InvoiceBlockUpdate {
  invoice_payment_block_state: typeof INVOICE_BLOCK_STATE_PAYMENT_GATE;
  invoice_payment_block_reason: string;
  invoice_payment_block_first_at: string;
  invoice_payment_block_checked_at: string;
  invoice_payment_block_attempts: number;
  invoice_payment_block_next_check_at: string;
}

/** Payment gate blocked → record / extend the invoice-specific block. */
export function buildInvoiceBlockUpdate(
  prev: InvoiceBlockPrev,
  reason: string,
  now: Date = new Date(),
): InvoiceBlockUpdate {
  const continuing = prev.invoice_payment_block_state === INVOICE_BLOCK_STATE_PAYMENT_GATE;
  const attempts = (continuing ? Math.max(0, prev.invoice_payment_block_attempts ?? 0) : 0) + 1;
  const firstAt = continuing && prev.invoice_payment_block_first_at
    ? prev.invoice_payment_block_first_at
    : now.toISOString();
  return {
    invoice_payment_block_state: INVOICE_BLOCK_STATE_PAYMENT_GATE,
    invoice_payment_block_reason: reason.slice(0, 500),
    invoice_payment_block_first_at: firstAt,
    invoice_payment_block_checked_at: now.toISOString(),
    invoice_payment_block_attempts: attempts,
    invoice_payment_block_next_check_at: invoiceBlockNextCheckAt(attempts, now).toISOString(),
  };
}

/** Payment state became invoice-eligible → targeted recovery clears the block. */
export function buildInvoiceBlockClear(now: Date = new Date()) {
  return {
    invoice_payment_block_state: null,
    invoice_payment_block_reason: null,
    invoice_payment_block_next_check_at: null,
    invoice_payment_block_checked_at: now.toISOString(),
  };
}

/** Sweep predicate: a blocked trip is only a candidate when its bounded check is due. */
export function isInvoiceBlockDue(
  row: { invoice_payment_block_next_check_at?: string | null },
  now: Date = new Date(),
): boolean {
  const next = row.invoice_payment_block_next_check_at;
  if (!next) return true;
  const t = Date.parse(next);
  return !Number.isFinite(t) || t <= now.getTime();
}
