import { describe, expect, it, vi } from 'vitest';
import { runSettlementWorker } from '@/runtime/queue/settlement-worker.ts';
import type { SettlementJobRecord } from '@/runtime/interfaces.ts';

describe('settlement worker', () => {
  const job: SettlementJobRecord = {
    id: 'id',
    operationId: 'operation',
    payloadRef: 'ref',
    status: 'pending',
    createdAt: '',
    updatedAt: '',
  };

  it('stops before claiming when cancellation arrives during a read', async () => {
    const controller = new AbortController();
    const adapter = {
      listClaimableSettlementJobs: vi.fn(async () => {
        controller.abort();
        return [job];
      }),
      claimSettlementJob: vi.fn(),
      finishSettlementJob: vi.fn(),
    };
    const handle = vi.fn();
    await runSettlementWorker(adapter, {
      owner: 'worker',
      leaseDurationMs: 1000,
      batchSize: 10,
      idleMs: 10,
      signal: controller.signal,
      handle,
    });
    expect(adapter.claimSettlementJob).not.toHaveBeenCalled();
    expect(handle).not.toHaveBeenCalled();
  });

  it('waits after an empty batch and exits on cancellation', async () => {
    const controller = new AbortController();
    const adapter = {
      listClaimableSettlementJobs: vi.fn(async () => {
        setTimeout(() => controller.abort(), 5);
        return [];
      }),
      claimSettlementJob: vi.fn(),
      finishSettlementJob: vi.fn(),
    };
    await runSettlementWorker(adapter, {
      owner: 'worker',
      leaseDurationMs: 1000,
      batchSize: 10,
      idleMs: 1000,
      signal: controller.signal,
      handle: vi.fn(),
    });
    expect(adapter.listClaimableSettlementJobs).toHaveBeenCalledTimes(1);
  });
});
