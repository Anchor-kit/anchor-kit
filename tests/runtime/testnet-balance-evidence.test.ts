import { describe, expect, it } from 'vitest';
import {
  captureTestnetBalance,
  verifyTestnetBalance,
} from '@/services/testnet-balance-evidence.ts';

describe('testnet balance evidence', () => {
  const recipient = 'recipient';
  const asset = { code: 'USD', issuer: 'issuer' };
  const hash = 'a'.repeat(64);
  const account = (balance: string) => ({
    account_id: recipient,
    balances: [
      { asset_type: 'credit_alphanum4', asset_code: 'USD', asset_issuer: 'issuer', balance },
    ],
  });
  const before = captureTestnetBalance(account('10.0000000'), '100', recipient, asset);
  const after = captureTestnetBalance(account('10.1000000'), '102', recipient, asset);
  const transaction = { hash, successful: true, ledger: 101 };
  const payments = {
    _embedded: {
      records: [
        {
          type: 'payment',
          to: recipient,
          asset_type: 'credit_alphanum4',
          asset_code: 'USD',
          asset_issuer: 'issuer',
          amount: '0.1000000',
        },
      ],
    },
  };

  it('records an exact delta and omits account identifiers from evidence', () => {
    const evidence = verifyTestnetBalance(before, after, recipient, hash, transaction, payments);
    expect(evidence.delta).toBe('0.1');
    expect(JSON.stringify(evidence)).not.toContain('"recipient"');
    expect(JSON.stringify(evidence)).not.toContain('"issuer"');
  });

  it('rejects a different recipient, asset, or unconfirmed transaction', () => {
    expect(() =>
      verifyTestnetBalance(before, after, 'other', hash, transaction, payments),
    ).toThrow();
    expect(() =>
      verifyTestnetBalance(
        before,
        { ...after, asset: { code: 'EUR' } },
        recipient,
        hash,
        transaction,
        payments,
      ),
    ).toThrow();
    expect(() =>
      verifyTestnetBalance(
        before,
        after,
        recipient,
        hash,
        { ...transaction, successful: false },
        payments,
      ),
    ).toThrow();
    expect(() =>
      captureTestnetBalance(account('10'), '100', recipient, { code: 'USD', issuer: 'other' }),
    ).toThrow();
  });
});
