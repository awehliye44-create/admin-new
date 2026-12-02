import { describe, expect, it } from 'vitest';
import { rejectsNoShowWaitingCharge } from '../../../supabase/functions/charge-lifecycle-fee/lib/noShowWaitingChargePolicy';

describe('no-show waiting charge policy', () => {
  it('rejects waiting charges on all no-show outcome representations', () => {
    expect(rejectsNoShowWaitingCharge('waiting_surcharge', { status: 'no_show' })).toBe(true);
    expect(rejectsNoShowWaitingCharge('waiting_surcharge', { financial_outcome: 'NO_SHOW' })).toBe(true);
    expect(rejectsNoShowWaitingCharge('waiting_surcharge', { no_show_charge_pence: 500 })).toBe(true);
    expect(rejectsNoShowWaitingCharge('waiting_surcharge', { status: 'no_show', no_show_charge_pence: 0 })).toBe(true);
    expect(rejectsNoShowWaitingCharge('waiting_surcharge', { status: 'completed' })).toBe(false);
    expect(rejectsNoShowWaitingCharge('no_show', { status: 'no_show' })).toBe(false);
  });
});