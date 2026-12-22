import { expect, it, vi } from 'vitest';
import { sampleSettlementAge } from '../../example/settlement-age.ts';

it('samples idle and pending settlement age without job labels', async () => {
  const gauge = vi.fn();
  const now = () => Date.parse('2026-01-01T00:01:00Z');
  await sampleSettlementAge({ listClaimableSettlementJobs: async () => [] }, now, gauge);
  await sampleSettlementAge(
    {
      listClaimableSettlementJobs: async () => [
        {
          id: 'job',
          operationId: 'op',
          payloadRef: 'private',
          status: 'pending',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
    },
    now,
    gauge,
  );
  expect(gauge.mock.calls).toEqual([
    [0, { stage: 'settlement' }],
    [60, { stage: 'settlement' }],
  ]);
});
