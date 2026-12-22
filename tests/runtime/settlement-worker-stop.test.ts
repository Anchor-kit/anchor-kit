import { expect, it } from 'bun:test';
import { unlinkSync } from 'node:fs';
import {
  makeSqliteDbUrlForTests,
  SqlDatabaseAdapter,
} from '../../src/runtime/database/sql-database-adapter.ts';
import { SettlementWorker } from '../../src/runtime/settlement/settlement-worker.ts';

it('stops polling and leaves an unfinished lease recoverable after the drain deadline', async () => {
  const url = makeSqliteDbUrlForTests();
  const adapter = new SqlDatabaseAdapter({ provider: 'sqlite', url });
  await adapter.connect();
  await adapter.migrate();
  await adapter.insertOrGetSettlementJob({
    id: 'job',
    operationId: 'operation',
    payloadRef: 'ref',
  });
  let started!: () => void;
  const running = new Promise<void>((resolve) => {
    started = resolve;
  });
  let finish!: () => void;
  const worker = new SettlementWorker(
    adapter,
    async () => {
      started();
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
    },
    { owner: 'worker', leaseMs: 100, pollMs: 5, drainMs: 10 },
  );
  try {
    worker.start();
    await running;
    await worker.stop();
    expect((await adapter.getSettlementJobByOperationId('operation'))?.status).toBe('processing');
    finish();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect((await adapter.listClaimableSettlementJobs(1))[0]?.operationId).toBe('operation');
    expect((await adapter.getSettlementJobByOperationId('operation'))?.status).toBe('processing');
  } finally {
    await worker.stop();
    await adapter.disconnect();
    try {
      unlinkSync(url.slice(5));
    } catch {
      /* Already removed. */
    }
  }
});
