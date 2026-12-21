import { expect, it, vi } from 'vitest';
import { claimSettlementJobWithTrace } from '../../src/services/settlement-lease-trace.ts';

it('traces successful claims without lease secrets', async () => {
  const lease = {
    job: {
      id: 'job',
      operationId: 'op',
      payloadRef: 'private',
      status: 'processing' as const,
      createdAt: '',
      updatedAt: '',
    },
    owner: 'worker',
    token: 'secret',
    expiresAt: '',
    attempt: 2,
  };
  const sink = vi.fn();
  await expect(
    claimSettlementJobWithTrace(
      { claimSettlementJob: async () => lease },
      { operationId: 'op', owner: 'worker', durationMs: 1000 },
      sink,
    ),
  ).resolves.toBe(lease);
  expect(sink).toHaveBeenCalledWith({
    transactionId: 'op',
    operationKey: 'op',
    event: 'lease_reclaimed',
    attemptCount: 2,
  });
});
