import { setTimeout } from 'node:timers/promises';

export interface SettlementIdleDelayOptions {
  minMs: number;
  maxMs: number;
  random?: () => number;
  signal?: AbortSignal;
}

/** Wait for a jittered interval before the next empty settlement poll. */
export function settlementIdleDelayMs({
  minMs,
  maxMs,
  random = Math.random,
}: SettlementIdleDelayOptions): number {
  if (
    !Number.isSafeInteger(minMs) ||
    !Number.isSafeInteger(maxMs) ||
    minMs < 0 ||
    maxMs < minMs ||
    maxMs > 2_147_483_647
  ) {
    throw new RangeError('Invalid settlement idle delay range');
  }
  const sample = random();
  if (!Number.isFinite(sample) || sample < 0 || sample >= 1) {
    throw new RangeError('Random sample must be at least zero and less than one');
  }
  return minMs + Math.floor(sample * (maxMs - minMs + 1));
}

export async function waitForSettlementIdlePoll(
  options: SettlementIdleDelayOptions,
): Promise<void> {
  await setTimeout(settlementIdleDelayMs(options), undefined, { signal: options.signal });
}
