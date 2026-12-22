import { describe, expect, it, vi } from 'vitest';
import { startSettlementLeaseHeartbeat } from '@/runtime/queue/settlement-lease-heartbeat.ts';

function fakeClock() {
  let callback: (() => void) | undefined;
  return {
    schedule(next: () => void, delay: number) {
      expect(delay).toBe(20);
      callback = next;
      return () => {
        callback = undefined;
      };
    },
    async tick() {
      const next = callback;
      callback = undefined;
      next?.();
      await Promise.resolve();
    },
    hasTimer() {
      return Boolean(callback);
    },
  };
}

describe('settlement lease heartbeat', () => {
  it('renews active work and signals loss on a failed renewal', async () => {
    const clock = fakeClock();
    const heartbeatSettlementJob = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const heartbeat = startSettlementLeaseHeartbeat(
      { heartbeatSettlementJob },
      {
        operationId: 'job',
        token: 'lease',
        durationMs: 100,
        intervalMs: 20,
      },
      clock,
    );
    await clock.tick();
    expect(heartbeatSettlementJob).toHaveBeenCalledTimes(1);
    expect(heartbeat.signal.aborted).toBe(false);
    await clock.tick();
    expect(heartbeat.signal.aborted).toBe(true);
    expect(clock.hasTimer()).toBe(false);
    await heartbeat.stop();
  });

  it('stops pending renewals when work ends', async () => {
    const clock = fakeClock();
    const heartbeatSettlementJob = vi.fn().mockResolvedValue(true);
    const heartbeat = startSettlementLeaseHeartbeat(
      { heartbeatSettlementJob },
      {
        operationId: 'job',
        token: 'lease',
        durationMs: 100,
        intervalMs: 20,
      },
      clock,
    );
    await heartbeat.stop();
    expect(clock.hasTimer()).toBe(false);
    expect(heartbeatSettlementJob).not.toHaveBeenCalled();
  });
});
