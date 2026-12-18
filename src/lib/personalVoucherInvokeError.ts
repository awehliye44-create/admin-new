/**
 * Admin copy for admin-create-personal-voucher failures.
 * supabase-js reports any non-2xx reply as a generic FunctionsHttpError with the
 * real body on `error.context`, so the reason is read from there. Database text
 * (`message`) is never shown.
 */
import { FunctionsHttpError } from '@supabase/supabase-js';

const GENERIC = 'Failed to create voucher';

const COPY_BY_CODE: Record<string, string> = {
  code_already_exists: 'This voucher code already exists',
  customer_not_found: 'Rider not found',
  'customer_id and code required': 'Enter a voucher code',
  'discount_type must be fixed or percent': 'Choose a fixed or percentage discount',
  'discount_value must be > 0': 'Discount value must be greater than 0',
  'percent discount cannot exceed 100': 'A percentage discount cannot exceed 100',
  'max_uses must be >= 1': 'Maximum uses must be at least 1',
  'min_fare must be >= 0': 'Minimum fare cannot be negative',
};

export function personalVoucherFailureMessage(
  body: { error?: unknown } | null | undefined,
  status?: number | null,
): string {
  const code = typeof body?.error === 'string' ? body.error.trim() : '';
  if (COPY_BY_CODE[code]) return COPY_BY_CODE[code];
  if (status === 401 || status === 403) return 'You do not have permission to create vouchers';
  return GENERIC;
}

export async function personalVoucherInvokeErrorMessage(error: unknown): Promise<string> {
  if (error instanceof FunctionsHttpError) {
    const response = error.context as Response | undefined;
    let body: { error?: unknown } | null = null;
    try {
      body = response ? await response.clone().json() : null;
    } catch {
      body = null;
    }
    return personalVoucherFailureMessage(body, response?.status ?? null);
  }
  return GENERIC;
}
