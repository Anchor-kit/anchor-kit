import { Networks, StrKey } from '@stellar/stellar-sdk';
import { readFile, writeFile } from 'node:fs/promises';
import {
  captureTestnetBalance,
  verifyTestnetBalance,
} from '../src/services/testnet-balance-evidence.ts';
import type { BalanceCapture, EvidenceAsset } from '../src/services/testnet-balance-evidence.ts';

const [mode, recipient, code, issuerArg, output, beforePath, hash] = process.argv.slice(2);
const issuer = issuerArg === '-' ? undefined : issuerArg;
if (
  !['capture', 'verify'].includes(mode) ||
  !StrKey.isValidEd25519PublicKey(recipient ?? '') ||
  !/^[a-zA-Z0-9]{1,12}$/.test(code ?? '') ||
  (issuer ? !StrKey.isValidEd25519PublicKey(issuer) : code !== 'XLM') ||
  !output ||
  (mode === 'verify' && (!beforePath || !/^[a-f0-9]{64}$/.test(hash ?? '')))
) {
  throw new Error(
    'Usage: capture|verify RECIPIENT CODE ISSUER_OR_DASH OUTPUT [BEFORE_FILE TX_HASH]',
  );
}
const asset: EvidenceAsset = { code, ...(issuer ? { issuer } : {}) };
const base = 'https://horizon-testnet.stellar.org/';
async function get(path: string) {
  const response = await fetch(new URL(path, base), {
    redirect: 'error',
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Horizon request failed: ${response.status}`);
  return {
    body: (await response.json()) as unknown,
    ledger: response.headers.get('latest-ledger'),
  };
}
const root = (await get('')).body;
if (
  !root ||
  typeof root !== 'object' ||
  !('network_passphrase' in root) ||
  root.network_passphrase !== Networks.TESTNET
)
  throw new Error('Horizon network mismatch');
const account = await get(`accounts/${recipient}`);
const capture = captureTestnetBalance(account.body, account.ledger, recipient, asset);
let evidence: unknown = capture;
if (mode === 'verify') {
  const before = JSON.parse(await readFile(beforePath, 'utf8')) as BalanceCapture;
  const transaction = await get(`transactions/${hash}`);
  const payments = await get(`transactions/${hash}/payments?limit=200`);
  evidence = verifyTestnetBalance(
    before,
    capture,
    recipient,
    hash,
    transaction.body,
    payments.body,
  );
}
await writeFile(output, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx' });
