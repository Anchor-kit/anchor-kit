import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { initiateRailPayment } from '@/services/rail-payment-initiation.ts';
import {
  makeSqliteDbUrlForTests,
  SqlDatabaseAdapter,
} from '@/runtime/database/sql-database-adapter.ts';
import type { PaymentRailAdapter } from '@/runtime/interfaces.ts';
import type { PaymentRailOperation } from '@/types/transaction.ts';

describe('rail initiation recovery', () => {
  it('recovers the persisted reference after a lost provider response', async () => {
    const url = makeSqliteDbUrlForTests();
    const database = new SqlDatabaseAdapter({ provider: 'sqlite', url });
    const providerRecords = new Map<string, PaymentRailOperation>();
    let submissions = 0;
    const makeRail = (): PaymentRailAdapter => ({
      provider: 'mock',
      capabilities: {
        initiation: true,
        eventVerification: false,
        statusLookup: true,
        recovery: true,
      },
      async initiate(input) {
        submissions++;
        providerRecords.set(input.reference, {
          operationId: input.operationId,
          provider: 'mock',
          reference: input.reference,
          amount: input.amount,
          status: 'succeeded',
        });
        throw new Error('Provider response lost');
      },
      async verifyEvent() {
        return { supported: false, reason: 'unsupported' };
      },
      async getStatus(input) {
        const value = providerRecords.get(input.reference);
        return value?.operationId === input.operationId
          ? { supported: true, value }
          : { supported: false, reason: 'not found' };
      },
      async recover(input) {
        return this.getStatus(input);
      },
    });
    const id = randomUUID();
    try {
      await database.connect();
      await database.migrate();
      await database.insertInteractiveTransaction({
        id,
        account: 'GTEST1234',
        kind: 'deposit',
        assetCode: 'USDC',
        amount: '10',
        status: 'incomplete',
      });
      await expect(
        initiateRailPayment({
          database,
          adapter: makeRail(),
          transactionId: id,
          amount: '10.00',
          currency: 'NGN',
        }),
      ).rejects.toMatchObject({ code: 'provider_unavailable' });
      await database.disconnect();
      await database.connect();
      const saved = await database.getInteractiveTransactionById(id);
      expect(saved).toMatchObject({
        railReference: `mock:anchor-${id}`,
        amountIn: '10.00',
        currency: 'NGN',
      });
      if (!saved?.railReference) throw new Error('Missing persisted reference');
      const recovered = await makeRail().recover({
        operationId: `deposit:mock:${saved.id}`,
        reference: saved.railReference,
      });
      expect(recovered).toMatchObject({
        supported: true,
        value: {
          operationId: `deposit:mock:${id}`,
          reference: saved.railReference,
          amount: { amount: saved.amountIn, currency: saved.currency },
          status: 'succeeded',
        },
      });
      expect(submissions).toBe(1);
    } finally {
      await database.disconnect();
      try {
        unlinkSync(url.slice('file:'.length));
      } catch {
        /* already removed */
      }
    }
  });
});
