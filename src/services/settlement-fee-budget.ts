export type SettlementFeeBudget =
  | { status: 'within_budget' }
  | { status: 'over_budget' }
  | { status: 'invalid' };

/** Compare nonnegative integer stroop amounts without converting to floating point. */
export function checkSettlementFeeBudget(maxFee: string, ceiling: string): SettlementFeeBudget {
  if (![maxFee, ceiling].every((value) => /^\d{1,128}$/.test(value))) return { status: 'invalid' };
  return BigInt(maxFee) <= BigInt(ceiling)
    ? { status: 'within_budget' }
    : { status: 'over_budget' };
}
