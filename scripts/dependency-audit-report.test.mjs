import { expect, it } from 'vitest';
import { createAuditReport } from '../scripts/dependency-audit-report.mjs';

it('retains actionable audit output and identifies the lockfile on failure', () => {
  const report = createAuditReport('fixture lock', {
    status: 1,
    stdout: '{"example":{"severity":"high"}}',
    stderr: '',
  });
  expect(report.lockfile.sha256).toMatch(/^[a-f0-9]{64}$/);
  expect(report.production.passed).toBe(false);
  expect(report.production.findings.example.severity).toBe('high');
  expect(
    createAuditReport('fixture lock', { status: 0, stdout: 'invalid' }).production.passed,
  ).toBe(false);
});
