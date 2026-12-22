import { expect, it } from 'vitest';
import { SqlDatabaseAdapter } from '../../../src/runtime/database/sql-database-adapter.ts';
import type { MigrationDiagnostic } from '../../../src/services/migration-diagnostics.ts';

it('reports core success and redacts failed plugin migration names', async () => {
  const events: MigrationDiagnostic[] = [];
  const db = new SqlDatabaseAdapter(
    { provider: 'sqlite', url: ':memory:' },
    [
      {
        name: 'private-plugin-name',
        up: async () => {
          throw new Error('private SQL');
        },
      },
    ],
    (event) => events.push(event),
  );
  await db.connect();
  try {
    await expect(db.migrate()).rejects.toThrow('private SQL');
    expect(events[0]).toMatchObject({ migrationId: 'core:001-initial-schema', result: 'success' });
    expect(events.at(-1)).toMatchObject({ migrationId: 'plugin', result: 'failure' });
    expect(JSON.stringify(events)).not.toContain('private');
    expect(events.every((event) => event.durationMs >= 0)).toBe(true);
  } finally {
    await db.disconnect();
  }
});
