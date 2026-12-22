import { Asset, StrKey } from '@stellar/stellar-sdk';
import Big from 'big.js';
import type { RecipientSnapshot } from './recipient-readiness.ts';

export type DistributionBalance = { status: 'sufficient' | 'insufficient' | 'unreadable' };

/** Check spendable issued asset balance after subtracting selling liabilities. */
export function assessDistributionBalance(input: {
  accountId: string;
  assetCode: string;
  issuer: string;
  amount: string;
  snapshot: RecipientSnapshot;
}): DistributionBalance {
  try {
    if (!StrKey.isValidEd25519PublicKey(input.accountId)) return { status: 'unreadable' };
    new Asset(input.assetCode, input.issuer);
    const decimal = /^\d+(?:\.\d{1,7})?$/;
    if (
      !decimal.test(input.amount) ||
      !new Big(input.amount).gt(0) ||
      input.snapshot.status !== 'found' ||
      input.snapshot.account.account_id !== input.accountId
    )
      return { status: 'unreadable' };
    const line = input.snapshot.account.balances.find(
      (balance) =>
        (balance.asset_type === 'credit_alphanum4' || balance.asset_type === 'credit_alphanum12') &&
        balance.asset_code === input.assetCode &&
        balance.asset_issuer === input.issuer,
    );
    if (
      !line ||
      (line.asset_type !== 'credit_alphanum4' && line.asset_type !== 'credit_alphanum12') ||
      !decimal.test(line.balance) ||
      !decimal.test(line.selling_liabilities)
    )
      return { status: 'unreadable' };
    return {
      status: new Big(line.balance).minus(line.selling_liabilities).gte(input.amount)
        ? 'sufficient'
        : 'insufficient',
    };
  } catch {
    return { status: 'unreadable' };
  }
}
