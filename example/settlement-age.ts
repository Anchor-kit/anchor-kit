import type { SettlementLeaseAdapter } from '../src/runtime/interfaces.ts';

/** Sample the oldest claimable settlement job as a host gauge in seconds. */
export async function sampleSettlementAge(
  database: Pick<SettlementLeaseAdapter, 'listClaimableSettlementJobs'>,
  now: () => number,
  gauge: (seconds: number, labels: { stage: 'settlement' }) => void,
): Promise<void> {
  const [oldest] = await database.listClaimableSettlementJobs(1);
  const created = oldest ? Date.parse(oldest.createdAt) : now();
  if (!Number.isFinite(created)) throw new Error('Invalid settlement creation time');
  gauge(Math.max(0, now() - created) / 1000, { stage: 'settlement' });
}
