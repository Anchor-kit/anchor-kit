import { expect, it } from 'vitest';
import { runOfflineGates } from './run-offline-acceptance.mjs';

it('records failures and explicit skips in the manifest', () => {
  const results = runOfflineGates(() => ({ status: 1 }));
  expect(results.filter((result) => result.status === 'failed')).toHaveLength(4);
  expect(results.filter((result) => result.status === 'skipped')).toHaveLength(3);
});
