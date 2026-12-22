import type { SettlementLeaseAdapter } from '../runtime/interfaces.ts';
import { emitTransactionTrace, type TransactionTraceSink } from './transaction-trace.ts';

/** Claim a lease and report ownership without exposing the lease token or payload. */
export async function claimSettlementJobWithTrace(
  adapter: Pick<SettlementLeaseAdapter, 'claimSettlementJob'>,
  input: Parameters<SettlementLeaseAdapter['claimSettlementJob']>[0],
  sink: TransactionTraceSink,
) {
  const lease = await adapter.claimSettlementJob(input);
  if (lease) {
    try {
      emitTransactionTrace(sink, {
        transactionId: lease.job.operationId,
        operationKey: lease.job.operationId,
        event: lease.attempt > 1 ? 'lease_reclaimed' : 'lease_claimed',
        attemptCount: lease.attempt,
      });
    } catch {
      // A trace failure must not hide a lease that the caller now owns.
    }
  }
  return lease;
}
