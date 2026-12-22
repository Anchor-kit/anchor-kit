import Big from 'big.js';
import { createHash } from 'node:crypto';

export interface EvidenceAsset {
  code: string;
  issuer?: string;
}

export interface BalanceCapture {
  recipientHash: string;
  asset: EvidenceAsset;
  balance: string;
  ledger: number;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decimal(value: unknown): value is string {
  return typeof value === 'string' && /^\d+(?:\.\d{1,7})?$/.test(value);
}

export function recipientHash(recipient: string): string {
  return createHash('sha256').update(recipient).digest('hex');
}

function matchesAsset(line: Record<string, unknown>, asset: EvidenceAsset): boolean {
  return asset.code === 'XLM' && !asset.issuer
    ? line.asset_type === 'native'
    : (line.asset_type === 'credit_alphanum4' || line.asset_type === 'credit_alphanum12') &&
        line.asset_code === asset.code &&
        line.asset_issuer === asset.issuer;
}

/** Extract only the requested balance from a Horizon account response. */
export function captureTestnetBalance(
  body: unknown,
  ledgerHeader: string | null,
  recipient: string,
  asset: EvidenceAsset,
): BalanceCapture {
  const ledger = Number(ledgerHeader);
  if (
    !ledgerHeader ||
    !Number.isSafeInteger(ledger) ||
    ledger < 1 ||
    !record(body) ||
    body.account_id !== recipient ||
    !Array.isArray(body.balances)
  ) {
    throw new Error('Invalid Horizon account response');
  }
  const lines = body.balances.filter(
    (line): line is Record<string, unknown> => record(line) && matchesAsset(line, asset),
  );
  if (lines.length !== 1 || !decimal(lines[0].balance)) throw new Error('Asset balance not found');
  return { recipientHash: recipientHash(recipient), asset, balance: lines[0].balance, ledger };
}

/** Verify a confirmed payment and its exact balance delta using recorded responses. */
export function verifyTestnetBalance(
  before: BalanceCapture,
  after: BalanceCapture,
  recipient: string,
  hash: string,
  transaction: unknown,
  payments: unknown,
) {
  if (
    !/^[a-f0-9]{64}$/.test(hash) ||
    before.recipientHash !== recipientHash(recipient) ||
    after.recipientHash !== before.recipientHash ||
    before.asset.code !== after.asset.code ||
    before.asset.issuer !== after.asset.issuer ||
    !decimal(before.balance) ||
    !decimal(after.balance) ||
    !Number.isSafeInteger(before.ledger) ||
    !Number.isSafeInteger(after.ledger) ||
    !record(transaction) ||
    transaction.hash !== hash ||
    transaction.successful !== true ||
    typeof transaction.ledger !== 'number' ||
    !Number.isSafeInteger(transaction.ledger) ||
    transaction.ledger <= before.ledger ||
    transaction.ledger > after.ledger ||
    !record(payments) ||
    !record(payments._embedded) ||
    !Array.isArray(payments._embedded.records) ||
    payments._embedded.records.length >= 200
  ) {
    throw new Error('Invalid or unconfirmed settlement evidence');
  }
  const matching = payments._embedded.records.filter(
    (payment): payment is Record<string, unknown> =>
      record(payment) &&
      payment.type === 'payment' &&
      payment.to === recipient &&
      matchesAsset(payment, before.asset),
  );
  if (!matching.length || matching.some((payment) => !decimal(payment.amount))) {
    throw new Error('Matching recipient payment not found');
  }
  const paid = matching.reduce((sum, payment) => sum.plus(String(payment.amount)), new Big(0));
  const delta = new Big(after.balance).minus(before.balance);
  if (!delta.gt(0) || !delta.eq(paid)) throw new Error('Balance delta does not match payment');
  return {
    network: 'testnet',
    transactionHash: hash,
    transactionLedger: transaction.ledger,
    recipientHash: before.recipientHash,
    asset: {
      code: before.asset.code,
      ...(before.asset.issuer ? { issuerHash: recipientHash(before.asset.issuer) } : {}),
    },
    before: { balance: before.balance, ledger: before.ledger },
    after: { balance: after.balance, ledger: after.ledger },
    delta: delta.toFixed(),
  };
}
