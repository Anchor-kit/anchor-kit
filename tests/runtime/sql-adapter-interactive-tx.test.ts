import { makeSqliteDbUrlForTests } from '@/core/factory.ts';
import { createSqlDatabaseAdapter } from '@/runtime/database/sql-database-adapter.ts';
import { randomUUID } from 'node:crypto';
import { unlinkSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '@/runtime/interfaces.ts';

describe('SqlDatabaseAdapter – interactive transaction status updates', () => {
  const dbUrl = makeSqliteDbUrlForTests();
  const dbPath = dbUrl.startsWith('file:') ? dbUrl.slice('file:'.length) : dbUrl;
  let db: DatabaseAdapter;

  beforeAll(async () => {
    db = createSqlDatabaseAdapter({ provider: 'sqlite', url: dbUrl });
    await db.connect();
    await db.migrate();
  });

  afterAll(async () => {
    await db.disconnect();
    try {
      unlinkSync(dbPath);
    } catch {
      // ignore
    }
  });

  it('updates status and reflects the change on fetch', async () => {
    const txId = randomUUID();
    const RealDate = Date;
    let currentTime = new RealDate('2026-01-01T00:00:00.000Z').getTime();

    class MockDate extends RealDate {
      constructor(value?: string | number | Date) {
        super(value === undefined ? currentTime : value);
      }

      static override now(): number {
        return currentTime;
      }
    }

    globalThis.Date = MockDate as DateConstructor;

    try {
      const inserted = await db.insertInteractiveTransaction({
        id: txId,
        account: 'GTEST1234',
        kind: 'deposit',
        assetCode: 'USDC',
        amount: '50.00',
        amountIn: '12345678901234567890.00000001',
        amountOut: '0.00000009',
        amountFee: '0.0000000000000000001',
        currency: 'USD',
        railReference: 'rail-ref-001',
        stellarTransactionHash: 'stellar-hash-001',
        status: 'pending_user_transfer_start',
      });

      expect(inserted.status).toBe('pending_user_transfer_start');
      expect(inserted.amountIn).toBe('12345678901234567890.00000001');
      expect(inserted.amountOut).toBe('0.00000009');
      expect(inserted.amountFee).toBe('0.0000000000000000001');
      expect(inserted.currency).toBe('USD');
      expect(inserted.railReference).toBe('rail-ref-001');
      expect(inserted.stellarTransactionHash).toBe('stellar-hash-001');

      currentTime = new RealDate('2026-01-01T00:00:01.000Z').getTime();
      await expect(db.updateTransactionStatus(txId, 'completed')).resolves.toBe(true);

      const fetched = await db.getInteractiveTransactionById(txId);
      expect(fetched).not.toBeNull();
      expect(fetched!.status).toBe('completed');
      expect(fetched!.amountIn).toBe('12345678901234567890.00000001');
      expect(fetched!.amountOut).toBe('0.00000009');
      expect(fetched!.amountFee).toBe('0.0000000000000000001');
      expect(fetched!.currency).toBe('USD');
      expect(fetched!.railReference).toBe('rail-ref-001');
      expect(fetched!.stellarTransactionHash).toBe('stellar-hash-001');
      expect(fetched!.updatedAt).not.toBe(inserted.updatedAt);
    } finally {
      globalThis.Date = RealDate;
    }
  });

  it('returns null for getInteractiveTransactionById when the transaction does not exist', async () => {
    const fetched = await db.getInteractiveTransactionById(randomUUID());
    expect(fetched).toBeNull();
  });

  it('persists rail payment intent idempotently before provider initiation', async () => {
    const txId = randomUUID();
    await db.insertInteractiveTransaction({
      id: txId,
      account: 'GTEST1234',
      kind: 'deposit',
      assetCode: 'USDC',
      amount: '50.00',
      status: 'incomplete',
    });

    await expect(
      db.setInteractiveTransactionRailPayment!({
        transactionId: txId,
        railReference: `mock:anchor-${txId}`,
        amountIn: '2500.00',
        currency: 'NGN',
      }),
    ).resolves.toBe(true);
    await expect(
      db.setInteractiveTransactionRailPayment!({
        transactionId: txId,
        railReference: `mock:anchor-${txId}`,
        amountIn: '2500.00',
        currency: 'NGN',
      }),
    ).resolves.toBe(true);
    await expect(
      db.setInteractiveTransactionRailPayment!({
        transactionId: txId,
        railReference: `mock:anchor-${txId}`,
        amountIn: '2501.00',
        currency: 'NGN',
      }),
    ).resolves.toBe(false);
    await expect(db.getInteractiveTransactionById(txId)).resolves.toMatchObject({
      amountIn: '2500.00',
      currency: 'NGN',
      railReference: `mock:anchor-${txId}`,
    });
    await expect(
      db.setInteractiveTransactionRailCheckout!({
        transactionId: txId,
        railReference: `mock:anchor-${txId}`,
        checkoutUrl: 'https://checkout.example/pay',
        providerReference: 'provider-1',
      }),
    ).resolves.toBe(true);
    await expect(db.getInteractiveTransactionById(txId)).resolves.toMatchObject({
      railCheckoutUrl: 'https://checkout.example/pay',
      railProviderReference: 'provider-1',
    });
  });

  it('persists one signed Stellar envelope and its hash for retry-safe submission', async () => {
    const txId = randomUUID();
    await db.insertInteractiveTransaction({
      id: txId,
      account: 'GTEST1234',
      kind: 'deposit',
      assetCode: 'USDC',
      amount: '50.00',
      status: 'pending_stellar',
    });
    const signedXdr = 'AAAA-signed-envelope';
    const hash = 'a'.repeat(64);

    await expect(
      db.persistSignedStellarTransaction!({
        transactionId: txId,
        signedXdr,
        transactionHash: hash,
      }),
    ).resolves.toBe(true);
    await expect(
      db.persistSignedStellarTransaction!({
        transactionId: txId,
        signedXdr,
        transactionHash: hash,
      }),
    ).resolves.toBe(true);
    await expect(
      db.persistSignedStellarTransaction!({
        transactionId: txId,
        signedXdr: 'different-envelope',
        transactionHash: 'b'.repeat(64),
      }),
    ).resolves.toBe(false);
    await expect(db.getInteractiveTransactionById(txId)).resolves.toMatchObject({
      stellarSignedXdr: signedXdr,
      stellarTransactionHash: hash,
    });
  });

  it('updates a transaction only when its current status matches the expected status', async () => {
    const txId = randomUUID();
    await db.insertInteractiveTransaction({
      id: txId,
      account: 'GTEST1234',
      kind: 'deposit',
      assetCode: 'USDC',
      amount: '50.00',
      status: 'pending_user_transfer_start',
    });

    await expect(
      db.updateTransactionStatus(txId, 'expired', 'pending_user_transfer_start'),
    ).resolves.toBe(true);
    await expect(
      db.updateTransactionStatus(txId, 'expired', 'pending_user_transfer_start'),
    ).resolves.toBe(false);
    await expect(db.getInteractiveTransactionById(txId)).resolves.toMatchObject({
      status: 'expired',
    });
  });
});
