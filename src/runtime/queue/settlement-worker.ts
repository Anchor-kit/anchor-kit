import { setTimeout as sleep } from 'node:timers/promises';
import type { SettlementJobLease, SettlementLeaseAdapter } from '@/runtime/interfaces.ts';

export interface SettlementWorkerOptions {
  owner: string;
  leaseDurationMs: number;
  batchSize: number;
  idleMs: number;
  signal: AbortSignal;
  handle: (
    lease: SettlementJobLease,
    signal: AbortSignal,
  ) => Promise<'pending' | 'completed' | 'failed'>;
}

/** Run a host-owned polling loop until the host cancels it. */
export async function runSettlementWorker(
  adapter: Pick<
    SettlementLeaseAdapter,
    'listClaimableSettlementJobs' | 'claimSettlementJob' | 'finishSettlementJob'
  >,
  options: SettlementWorkerOptions,
): Promise<void> {
  if (
    !options.owner.trim() ||
    !Number.isSafeInteger(options.batchSize) ||
    options.batchSize < 1 ||
    !Number.isSafeInteger(options.idleMs) ||
    options.idleMs < 1 ||
    !Number.isSafeInteger(options.leaseDurationMs) ||
    options.leaseDurationMs < 1
  ) {
    throw new RangeError('Invalid settlement worker options');
  }
  while (!options.signal.aborted) {
    const jobs = await adapter.listClaimableSettlementJobs(options.batchSize);
    for (const job of jobs) {
      if (options.signal.aborted) return;
      const lease = await adapter.claimSettlementJob({
        operationId: job.operationId,
        owner: options.owner,
        durationMs: options.leaseDurationMs,
      });
      if (!lease) continue;
      if (options.signal.aborted) {
        await adapter.finishSettlementJob({
          operationId: job.operationId,
          token: lease.token,
          status: 'pending',
        });
        return;
      }
      // A handler failure leaves the lease to expire for recovery.
      const status = await options.handle(lease, options.signal);
      await adapter.finishSettlementJob({
        operationId: job.operationId,
        token: lease.token,
        status,
      });
    }
    if (options.signal.aborted) return;
    if (jobs.length === 0) {
      try {
        await sleep(options.idleMs, undefined, { signal: options.signal });
      } catch (error) {
        if (!options.signal.aborted) throw error;
      }
    }
  }
}
