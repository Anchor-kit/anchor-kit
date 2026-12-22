import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const gates = [
  { name: 'lint', command: 'bun', args: ['run', 'lint'] },
  { name: 'types', command: 'bun', args: ['run', 'typecheck'] },
  {
    name: 'local acceptance',
    command: 'bun',
    args: [
      'test',
      'tests/utils/stellar.test.ts',
      'tests/core/config.test.ts',
      'tests/runtime/auth-challenge-replay.test.ts',
      'tests/runtime/database/sql-database-adapter.test.ts',
      'tests/runtime/database/postgres-json-shapes.test.ts',
      'tests/runtime/background-lifecycle.test.ts',
      'tests/runtime/database/settlement-jobs.test.ts',
      'tests/runtime/transaction-watcher.unit.test.ts',
    ],
  },
  { name: 'documentation', command: 'node', args: ['scripts/check-doc-acceptance.mjs'] },
];

export function runOfflineGates(run = spawnSync) {
  const results = gates.map(({ name, command, args }) => {
    const start = performance.now();
    const result = run(command, args, { stdio: 'inherit' });
    return {
      name,
      command,
      args,
      status: result.status === 0 ? 'passed' : 'failed',
      exitCode: result.status ?? null,
      durationMs: Math.round(performance.now() - start),
    };
  });
  results.push(
    ...['packed consumer', 'live PostgreSQL', 'testnet'].map((name) => ({
      name,
      status: 'skipped',
      reason: 'Requires a separate opt-in environment',
    })),
  );
  return results;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = runOfflineGates();
  writeFileSync(
    process.argv[2] || 'offline-acceptance.json',
    JSON.stringify({ results }, null, 2) + '\n',
  );
  if (results.some((result) => result.status === 'failed')) process.exitCode = 1;
}
