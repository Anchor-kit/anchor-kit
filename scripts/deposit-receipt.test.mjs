import { expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { validateDepositReceipt } from '../scripts/validate-deposit-receipt.mjs';

it('requires all deposit evidence fields', () => {
  const fixture = JSON.parse(
    readFileSync(new URL('../fixtures/deposit-receipt.example.json', import.meta.url), 'utf8'),
  );
  expect(validateDepositReceipt(fixture)).toBe(true);
  for (const key of Object.keys(fixture)) {
    const missing = { ...fixture };
    delete missing[key];
    expect(validateDepositReceipt(missing)).toBe(false);
  }
  expect(validateDepositReceipt({ ...fixture, checks: { balance: true } })).toBe(false);
});
