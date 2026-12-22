import { expect, it } from 'bun:test';
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from '@stellar/stellar-sdk';
import { Database } from 'bun:sqlite';
import { unlinkSync } from 'node:fs';
import {
  makeSqliteDbUrlForTests,
  SqlDatabaseAdapter,
} from '../../src/runtime/database/sql-database-adapter.ts';
import { HorizonNetworkClient } from '../../src/services/horizon-network-client.ts';

it('recovers a confirmed settlement after a worker crash without submitting twice', async () => {
  const source = Keypair.random();
  const recipient = Keypair.random().publicKey();
  const tx = new TransactionBuilder(new Account(source.publicKey(), '1'), {
    fee: '100',
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.payment({ destination: recipient, asset: Asset.native(), amount: '5' }))
    .setTimeout(60)
    .build();
  tx.sign(source);
  const hash = tx.hash().toString('hex');
  let submissions = 0;
  const horizon = new HorizonNetworkClient(
    { horizonUrl: 'https://horizon.example/', networkPassphrase: Networks.TESTNET },
    async (input, init) => {
      if (String(input) === 'https://horizon.example/')
        return Response.json({ network_passphrase: Networks.TESTNET });
      if (init?.method === 'POST') submissions++;
      return Response.json({ hash, successful: true, ledger: 123 });
    },
  );
  const url = makeSqliteDbUrlForTests();
  const first = new SqlDatabaseAdapter({ provider: 'sqlite', url });
  const recovered = new SqlDatabaseAdapter({ provider: 'sqlite', url });
  await first.connect();
  await first.migrate();
  try {
    await first.insertInteractiveTransaction({
      id: 'tx',
      account: recipient,
      kind: 'deposit',
      assetCode: 'XLM',
      amount: '5',
      status: 'pending_stellar',
    });
    await first.insertOrGetSettlementJob({ id: 'job', operationId: 'op', payloadRef: 'tx' });
    const lease = await first.claimSettlementJob({
      operationId: 'op',
      owner: 'first',
      durationMs: 60000,
    });
    expect(lease).not.toBeNull();
    const submitted = await horizon.submitTransaction(tx.toXDR());
    expect(submitted.outcome).toBe('confirmed');
    expect(
      (
        await first.confirmSettlement({
          transactionId: 'tx',
          transactionHash: hash,
          amount: '5',
          recipient,
        })
      ).outcome,
    ).toBe('completed');
    // Crash before finishing the job. Expire the lease to allow recovery.
    await first.disconnect();
    const raw = new Database(url.slice(5));
    try {
      raw
        .prepare(
          "UPDATE settlement_jobs SET lease_expires_at = '2000-01-01T00:00:00Z' WHERE operation_id = ?",
        )
        .run('op');
    } finally {
      raw.close();
    }
    await recovered.connect();
    const next = await recovered.claimSettlementJob({
      operationId: 'op',
      owner: 'recovery',
      durationMs: 60000,
    });
    expect(next).not.toBeNull();
    const transaction = await recovered.getInteractiveTransactionById(next!.job.payloadRef);
    if (transaction?.status !== 'completed') await horizon.submitTransaction(tx.toXDR());
    expect(
      await recovered.finishSettlementJob({
        operationId: 'op',
        token: next!.token,
        status: 'completed',
      }),
    ).toBe(true);
    expect(submissions).toBe(1);
  } finally {
    await first.disconnect();
    await recovered.disconnect();
    try {
      unlinkSync(url.slice(5));
    } catch {
      /* Already removed. */
    }
  }
});
