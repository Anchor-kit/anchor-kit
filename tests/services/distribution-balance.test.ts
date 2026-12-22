import { expect, it } from 'bun:test';
import { Keypair } from '@stellar/stellar-sdk';
import { assessDistributionBalance } from '../../src/runtime/settlement/distribution-balance.ts';
import type { Horizon } from '@stellar/stellar-sdk';

it('compares spendable funds and distinguishes unreadable balances', () => {
  const accountId = Keypair.random().publicKey();
  const issuer = Keypair.random().publicKey();
  const balances = [
    {
      asset_type: 'credit_alphanum4',
      asset_code: 'USDC',
      asset_issuer: issuer,
      balance: '10.0000000',
      selling_liabilities: '2.0000000',
    },
  ] as Horizon.HorizonApi.BalanceLine[];
  const input = {
    accountId,
    issuer,
    assetCode: 'USDC',
    amount: '8',
    snapshot: {
      status: 'found' as const,
      account: { account_id: accountId, balances },
    },
  };
  expect(assessDistributionBalance(input).status).toBe('sufficient');
  expect(assessDistributionBalance({ ...input, amount: '8.0000001' }).status).toBe('insufficient');
  expect(assessDistributionBalance({ ...input, snapshot: { status: 'unavailable' } }).status).toBe(
    'unreadable',
  );
});
