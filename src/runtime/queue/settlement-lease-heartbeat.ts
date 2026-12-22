import type { SettlementLeaseAdapter } from '@/runtime/interfaces.ts';

export function startSettlementLeaseHeartbeat(
  adapter: Pick<SettlementLeaseAdapter, 'heartbeatSettlementJob'>,
  input: { operationId: string; token: string; durationMs: number; intervalMs: number },
  clock: { schedule: (callback: () => void, delayMs: number) => () => void } = {
    schedule(callback, delayMs) {
      const timer = setTimeout(callback, delayMs);
      return () => clearTimeout(timer);
    },
  },
): { signal: AbortSignal; stop: () => Promise<void> } {
  if (
    !Number.isSafeInteger(input.intervalMs) ||
    input.intervalMs < 1 ||
    !Number.isSafeInteger(input.durationMs) ||
    input.intervalMs >= input.durationMs
  ) {
    throw new RangeError('Heartbeat interval must be shorter than the lease duration');
  }
  const controller = new AbortController();
  let stopped = false;
  let pending: Promise<void> | undefined;
  let cancelTimer: () => void;
  const schedule = () => {
    cancelTimer = clock.schedule(() => {
      pending = renew();
    }, input.intervalMs);
  };
  const renew = async () => {
    let renewed = false;
    try {
      renewed = await adapter.heartbeatSettlementJob({
        operationId: input.operationId,
        token: input.token,
        durationMs: input.durationMs,
      });
    } catch {
      // A failed renewal leaves ownership uncertain.
    }
    if (stopped) return;
    if (!renewed) {
      controller.abort(new Error('Settlement lease renewal failed'));
      return;
    }
    schedule();
  };
  schedule();
  return {
    signal: controller.signal,
    async stop() {
      stopped = true;
      cancelTimer();
      await pending;
    },
  };
}
