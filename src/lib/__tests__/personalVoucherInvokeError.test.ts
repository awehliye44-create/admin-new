import { describe, expect, it } from 'vitest';
import { FunctionsHttpError } from '@supabase/supabase-js';
import {
  personalVoucherFailureMessage,
  personalVoucherInvokeErrorMessage,
} from '../personalVoucherInvokeError';

const httpError = (body: unknown, status: number) =>
  new FunctionsHttpError(new Response(JSON.stringify(body), { status }));

describe('personal voucher failure copy', () => {
  it('tells the admin a duplicate code already exists', async () => {
    const error = httpError(
      { success: false, error: 'code_already_exists', message: 'duplicate key value violates unique constraint' },
      409,
    );
    expect(await personalVoucherInvokeErrorMessage(error)).toBe('This voucher code already exists');
  });

  it('never shows the generic non-2xx text or database text', async () => {
    const error = httpError({ success: false, error: 'insert_failed', message: 'relation "x" does not exist' }, 500);
    expect(await personalVoucherInvokeErrorMessage(error)).toBe('Failed to create voucher');
  });

  it('explains a refused request', () => {
    expect(personalVoucherFailureMessage({ error: 'forbidden' }, 403)).toBe(
      'You do not have permission to create vouchers',
    );
  });
});
