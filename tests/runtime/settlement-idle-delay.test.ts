import { describe, expect, it } from 'vitest';
import {
  settlementIdleDelayMs,
  waitForSettlementIdlePoll,
} from '@/runtime/queue/settlement-idle-delay.ts';

describe('settlement idle delay', () => {
  it('uses the supplied random source within the configured range', () => {
    expect(settlementIdleDelayMs({ minMs: 10, maxMs: 20, random: () => 0 })).toBe(10);
    expect(settlementIdleDelayMs({ minMs: 10, maxMs: 20, random: () => 0.5 })).toBe(15);
    expect(settlementIdleDelayMs({ minMs: 10, maxMs: 20, random: () => 0.999 })).toBe(20);
  });

  it('cancels the wait when the worker stops', async () => {
    const controller = new AbortController();
    const wait = waitForSettlementIdlePoll({ minMs: 1000, maxMs: 1000, signal: controller.signal });
    controller.abort();
    await expect(wait).rejects.toMatchObject({ name: 'AbortError' });
  });
});
