import { describe, expect, it } from 'vitest';
import { paystackAmountFromSubunits } from '@/services/paystack-amount.ts';

describe('Paystack subunits', () => {
  it('preserves decimal currency subunits and rejects fractional XOF', () => {
    expect(paystackAmountFromSubunits(1230, 'NGN')).toBe('12.30');
    expect(paystackAmountFromSubunits(1200, 'XOF')).toBe('12');
    expect(paystackAmountFromSubunits(1230, 'XOF')).toBeNull();
    expect(paystackAmountFromSubunits(12.3, 'NGN')).toBeNull();
  });
});
