/** Convert Paystack subunits to a decimal amount. Reject fractional XOF for reconciliation. */
export function paystackAmountFromSubunits(subunits: number, currency: string): string | null {
  if (!Number.isSafeInteger(subunits) || subunits <= 0) return null;
  const value = BigInt(subunits);
  const whole = value / 100n;
  const fraction = value % 100n;
  if (currency === 'XOF') return fraction === 0n ? whole.toString() : null;
  return `${whole}.${fraction.toString().padStart(2, '0')}`;
}
