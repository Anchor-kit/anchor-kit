import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

export function createAuditReport(lockfile, result) {
  let findings = null;
  try {
    findings = JSON.parse(result.stdout || '');
  } catch {
    /* Keep malformed output visible. */
  }
  return {
    lockfile: { path: 'bun.lock', sha256: createHash('sha256').update(lockfile).digest('hex') },
    production: {
      exitCode: result.status ?? null,
      passed: result.status === 0 && findings !== null,
      findings,
      output: result.stdout || '',
      error: result.stderr || result.error?.message || '',
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = spawnSync('bun', ['audit', '--production', '--json'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  const report = createAuditReport(readFileSync('bun.lock'), result);
  writeFileSync(
    process.argv[2] || 'dependency-audit-report.json',
    JSON.stringify(report, null, 2) + '\n',
  );
  if (!report.production.passed) {
    console.error(report.production.output || report.production.error || 'Dependency audit failed');
    process.exitCode = 1;
  }
}
