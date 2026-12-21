import { expect, it, vi } from 'vitest';
import { SqlDatabaseAdapter } from '../../../src/runtime/database/sql-database-adapter.ts';
import { dispatchTransactionTransitions } from '../../../src/services/transaction-transition-dispatch.ts';

it('audits committed changes once and retries failed hooks', async () => {
  const db = new SqlDatabaseAdapter({ provider: 'sqlite', url: ':memory:' });
  await db.connect();
  try {
    await db.migrate();
    await db.insertInteractiveTransaction({
      id: 'tx',
      account: 'GACCOUNT',
      kind: 'deposit',
      assetCode: 'USDC',
      amount: '1',
      status: 'incomplete',
    });
    expect(await db.updateTransactionStatus('tx', 'pending_user', 'incomplete')).toBe(true);
    expect(await db.updateTransactionStatus('tx', 'pending_user', 'incomplete')).toBe(false);
    const events = await db.listUndeliveredTransactionTransitions('plugin', 10);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      transactionId: 'tx',
      operationId: 'tx',
      oldStatus: 'incomplete',
      newStatus: 'pending_user',
    });
    const hook = vi
      .fn()
      .mockRejectedValueOnce(new Error('unavailable'))
      .mockResolvedValue(undefined);
    const plugins = [{ id: 'plugin', hooks: { onTransactionStatusChange: hook } }];
    await dispatchTransactionTransitions(db, plugins);
    expect(await db.listUndeliveredTransactionTransitions('plugin', 10)).toEqual(events);
    await dispatchTransactionTransitions(db, plugins);
    await dispatchTransactionTransitions(db, plugins);
    expect(hook).toHaveBeenCalledTimes(2);
    expect(await db.listUndeliveredTransactionTransitions('plugin', 10)).toEqual([]);
  } finally {
    await db.disconnect();
  }
});
