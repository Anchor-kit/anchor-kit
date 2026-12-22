import { expect, it, vi } from 'vitest';
import { measurePaystackStatus } from '../../src/services/paystack-status-metrics.ts';

it('records bounded outcomes and elapsed time for each lookup', async () => {
  const observe = vi.fn();
  const input = { operationId: 'op', reference: 'ref-1' };
  const success = async () =>
    Response.json({
      status: true,
      data: {
        domain: 'test',
        reference: 'ref-1',
        amount: 100,
        currency: 'NGN',
        status: 'success',
      },
    });
  const timeout = async () => {
    throw new DOMException('private', 'TimeoutError');
  };
  const failure = async () => {
    throw new Error('private');
  };
  for (const fetch of [success, timeout, failure]) {
    const ticks = [10, 17];
    await measurePaystackStatus(input, {
      secretKey: 'sk_test_example',
      fetch,
      now: () => ticks.shift()!,
      observe,
    }).catch(() => {});
  }
  expect(observe.mock.calls).toEqual([
    [7, 'success'],
    [7, 'timeout'],
    [7, 'failure'],
  ]);
});
