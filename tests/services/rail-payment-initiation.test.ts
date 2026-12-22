import { describe, expect, it, vi } from 'vitest';
import { initiateRailPayment } from '@/services/rail-payment-initiation.ts';
import type { PaymentRailAdapter } from '@/runtime/interfaces.ts';
import type { InteractiveTransactionRecord } from '@/runtime/interfaces.ts';

const transaction: InteractiveTransactionRecord = {
  id: 'transaction-1',
  account: 'GACCOUNT',
  kind: 'deposit',
  assetCode: 'USDC',
  amount: '5',
  status: 'incomplete',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  railReference: null,
};

describe('initiateRailPayment', () => {
  it('rejects nondecimal and nonpositive amounts before accessing the database', async () => {
    const getInteractiveTransactionById = vi.fn();
    const initiate = vi.fn();
    const adapter: PaymentRailAdapter = {
      provider: 'mock',
      capabilities: {
        initiation: true,
        eventVerification: false,
        statusLookup: false,
        recovery: false,
      },
      initiate,
      async verifyEvent() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async getStatus() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async recover() {
        return { supported: false, reason: 'unsupported in test' };
      },
    };
    for (const amount of ['1e3', '0', '-1', 'NaN', ' 10 ']) {
      await expect(
        initiateRailPayment({
          database: { getInteractiveTransactionById },
          adapter,
          transactionId: transaction.id,
          amount,
          currency: 'NGN',
        }),
      ).rejects.toMatchObject({ code: 'invalid_payment' });
    }
    expect(getInteractiveTransactionById).not.toHaveBeenCalled();
    expect(initiate).not.toHaveBeenCalled();
  });

  it('stores a secure checkout and resumes it without calling the provider again', async () => {
    let stored = { ...transaction };
    const save = vi.fn(async (input: { checkoutUrl: string; providerReference?: string }) => {
      stored = {
        ...stored,
        railCheckoutUrl: input.checkoutUrl,
        railProviderReference: input.providerReference,
      };
      return true;
    });
    const database = {
      getInteractiveTransactionById: async () => stored,
      setInteractiveTransactionRailPayment: async (input: {
        railReference: string;
        amountIn: string;
        currency: string;
      }) => {
        stored = { ...stored, ...input };
        return true;
      },
      setInteractiveTransactionRailCheckout: save,
    };
    const initiate = vi.fn(async () => ({
      supported: true as const,
      value: {
        operationId: 'deposit:mock:transaction-1',
        provider: 'mock',
        reference: 'mock:anchor-transaction-1',
        amount: { amount: '2500', currency: 'NGN' },
        status: 'pending' as const,
        checkoutUrl: 'https://checkout.example/pay',
        providerReference: 'provider-1',
      },
    }));
    const unsupported = async () => ({ supported: false as const, reason: 'Unsupported' });
    const adapter: PaymentRailAdapter = {
      provider: 'mock',
      capabilities: {
        initiation: true,
        eventVerification: false,
        statusLookup: false,
        recovery: false,
      },
      initiate,
      verifyEvent: unsupported,
      getStatus: unsupported,
      recover: unsupported,
    };
    const input = {
      database,
      adapter,
      transactionId: transaction.id,
      amount: '2500',
      currency: 'ngn',
    };
    const first = await initiateRailPayment(input);
    expect(await initiateRailPayment(input)).toEqual(first);
    expect(initiate).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledTimes(1);
  });
  it('persists expected fiat values before creating one stable provider operation', async () => {
    const setInteractiveTransactionRailPayment = vi.fn().mockResolvedValue(true);
    const database = {
      getInteractiveTransactionById: vi.fn().mockResolvedValue(transaction),
      setInteractiveTransactionRailPayment,
    };
    const initiate = vi.fn().mockResolvedValue({
      supported: true,
      value: {
        operationId: 'deposit:mock:transaction-1',
        provider: 'mock',
        reference: 'mock:anchor-transaction-1',
        amount: { amount: '2500.00', currency: 'NGN' },
        status: 'pending',
      },
    });
    const adapter: PaymentRailAdapter = {
      provider: 'mock',
      capabilities: {
        initiation: true,
        eventVerification: false,
        statusLookup: false,
        recovery: false,
      },
      initiate,
      async verifyEvent() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async getStatus() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async recover() {
        return { supported: false, reason: 'unsupported in test' };
      },
    };

    await expect(
      initiateRailPayment({
        database,
        adapter,
        transactionId: transaction.id,
        amount: '2500',
        currency: 'ngn',
      }),
    ).resolves.toMatchObject({
      operationId: 'deposit:mock:transaction-1',
      reference: 'mock:anchor-transaction-1',
    });
    expect(setInteractiveTransactionRailPayment).toHaveBeenCalledWith({
      transactionId: transaction.id,
      railReference: 'mock:anchor-transaction-1',
      amountIn: '2500',
      currency: 'NGN',
    });
    expect(setInteractiveTransactionRailPayment.mock.invocationCallOrder[0]).toBeLessThan(
      initiate.mock.invocationCallOrder[0]!,
    );
  });

  it('rejects different or malformed provider amounts', async () => {
    const adapter: PaymentRailAdapter = {
      provider: 'mock',
      capabilities: {
        initiation: true,
        eventVerification: false,
        statusLookup: false,
        recovery: false,
      },
      initiate: vi.fn(),
      async verifyEvent() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async getStatus() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async recover() {
        return { supported: false, reason: 'unsupported in test' };
      },
    };
    for (const amount of ['10.01', '1e1', 'invalid']) {
      adapter.initiate = vi.fn().mockResolvedValue({
        supported: true,
        value: {
          operationId: 'deposit:mock:transaction-1',
          provider: 'mock',
          reference: 'mock:anchor-transaction-1',
          amount: { amount, currency: 'NGN' },
          status: 'pending',
        },
      });
      await expect(
        initiateRailPayment({
          database: {
            getInteractiveTransactionById: vi.fn().mockResolvedValue(transaction),
            setInteractiveTransactionRailPayment: vi.fn().mockResolvedValue(true),
          },
          adapter,
          transactionId: transaction.id,
          amount: '10.00',
          currency: 'NGN',
        }),
      ).rejects.toMatchObject({ code: 'provider_mismatch' });
    }
  });

  it('does not create a provider operation when persisted intent conflicts', async () => {
    const initiate = vi.fn();
    const adapter: PaymentRailAdapter = {
      provider: 'mock',
      capabilities: {
        initiation: true,
        eventVerification: false,
        statusLookup: false,
        recovery: false,
      },
      initiate,
      async verifyEvent() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async getStatus() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async recover() {
        return { supported: false, reason: 'unsupported in test' };
      },
    };
    await expect(
      initiateRailPayment({
        database: {
          getInteractiveTransactionById: vi.fn().mockResolvedValue(transaction),
          setInteractiveTransactionRailPayment: vi.fn().mockResolvedValue(false),
        },
        adapter,
        transactionId: transaction.id,
        amount: '2500',
        currency: 'NGN',
      }),
    ).rejects.toMatchObject({ code: 'transaction_conflict' });
    expect(initiate).not.toHaveBeenCalled();
  });

  it('rejects a non-deposit database record before persisting or initiating', async () => {
    const setInteractiveTransactionRailPayment = vi.fn();
    const initiate = vi.fn();
    const adapter: PaymentRailAdapter = {
      provider: 'mock',
      capabilities: {
        initiation: true,
        eventVerification: false,
        statusLookup: false,
        recovery: false,
      },
      initiate,
      async verifyEvent() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async getStatus() {
        return { supported: false, reason: 'unsupported in test' };
      },
      async recover() {
        return { supported: false, reason: 'unsupported in test' };
      },
    };

    await expect(
      initiateRailPayment({
        database: {
          getInteractiveTransactionById: vi
            .fn()
            .mockResolvedValue({ ...transaction, kind: 'withdrawal' }),
          setInteractiveTransactionRailPayment,
        },
        adapter,
        transactionId: transaction.id,
        amount: '2500',
        currency: 'NGN',
      }),
    ).rejects.toMatchObject({ code: 'transaction_conflict' });
    expect(setInteractiveTransactionRailPayment).not.toHaveBeenCalled();
    expect(initiate).not.toHaveBeenCalled();
  });
});
