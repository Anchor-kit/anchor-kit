import { expect, it } from 'vitest';
import { getReadinessDiagnostic } from '../../src/services/readiness-diagnostics.ts';

it('reports lifecycle and delayed database probes to the host', async () => {
  const database = { checkReadiness: () => new Promise<void>(() => {}) };
  expect(await getReadinessDiagnostic(database, () => false, 5)).toBe('lifecycle');
  expect(await getReadinessDiagnostic(database, () => true, 5)).toBe('probe_timeout');
  expect(await getReadinessDiagnostic({}, () => true, 5)).toBe('probe_unavailable');
});
