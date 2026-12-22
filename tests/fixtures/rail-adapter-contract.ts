import assert from 'node:assert/strict';
import type { PaymentRailAdapter } from '../../src/runtime/interfaces.ts';
import type {
  PaymentRailInitiationRequest,
  PaymentRailOperation,
} from '../../src/types/transaction.ts';

/** A host injects this transport into its adapter instead of calling a provider. */
export type RailFixtureTransport = (
  request: PaymentRailInitiationRequest,
) => Promise<PaymentRailOperation>;

export async function checkRailAdapterContract(
  createAdapter: (transport: RailFixtureTransport) => PaymentRailAdapter,
): Promise<void> {
  const operations = new Map<string, PaymentRailOperation>();
  const transport: RailFixtureTransport = async (request) => {
    const existing = operations.get(request.operationId);
    if (existing) {
      assert.equal(existing.reference, request.reference);
      assert.deepEqual(existing.amount, request.amount);
      return existing;
    }
    const operation: PaymentRailOperation = {
      operationId: request.operationId,
      provider: 'fixture',
      reference: request.reference,
      providerReference: `provider-${request.operationId}`,
      amount: request.amount,
      status: 'pending',
    };
    operations.set(request.operationId, operation);
    return operation;
  };
  const adapter = createAdapter(transport);
  const request: PaymentRailInitiationRequest = {
    operationId: 'op-1',
    reference: 'anchor-1',
    accountId: 'GACCOUNT',
    amount: { amount: '10.25', currency: 'NGN' },
  };
  assert.equal(adapter.capabilities.initiation, true);
  const first = await adapter.initiate(request);
  const replay = await adapter.initiate(request);
  assert.equal(first.supported, true);
  assert.deepEqual(replay, first);
  if (first.supported) {
    assert.equal(first.value.operationId, request.operationId);
    assert.equal(first.value.reference, request.reference);
    assert.equal(first.value.provider, adapter.provider);
    assert.deepEqual(first.value.amount, request.amount);
  }
  assert.equal(operations.size, 1);
  if (!adapter.capabilities.eventVerification) {
    assert.equal((await adapter.verifyEvent({ rawBody: '{}' })).supported, false);
  }
  if (!adapter.capabilities.statusLookup) {
    assert.equal((await adapter.getStatus(request)).supported, false);
  }
  if (!adapter.capabilities.recovery) {
    assert.equal((await adapter.recover(request)).supported, false);
  }
}
