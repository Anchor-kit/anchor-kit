import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export function validateDepositReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object' || Array.isArray(receipt)) return false;
  const { sdkVersion, commit, network, hash, ledger, checks } = receipt;
  return (
    typeof sdkVersion === 'string' &&
    /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(sdkVersion) &&
    typeof commit === 'string' &&
    /^[a-f0-9]{40}$/i.test(commit) &&
    network === 'testnet' &&
    typeof hash === 'string' &&
    /^[a-f0-9]{64}$/i.test(hash) &&
    Number.isSafeInteger(ledger) &&
    ledger > 0 &&
    checks?.balance === true &&
    checks?.replay === true
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const receipt = JSON.parse(await readFile(process.argv[2], 'utf8'));
    if (!validateDepositReceipt(receipt)) throw new Error('Invalid deposit receipt');
    console.log('Deposit receipt valid');
  } catch {
    console.error('Invalid or unreadable deposit receipt');
    process.exitCode = 1;
  }
}
