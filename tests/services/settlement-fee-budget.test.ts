import { expect, it } from 'bun:test';
import { checkSettlementFeeBudget } from '../../src/services/settlement-fee-budget.ts';

it('compares exact stroop values at the budget boundary', () => {
  expect(checkSettlementFeeBudget('0', '0').status).toBe('within_budget');
  expect(checkSettlementFeeBudget('9007199254740993', '9007199254740993').status).toBe(
    'within_budget',
  );
  expect(checkSettlementFeeBudget('9007199254740994', '9007199254740993').status).toBe(
    'over_budget',
  );
  expect(checkSettlementFeeBudget('1.5', '2').status).toBe('invalid');
});
