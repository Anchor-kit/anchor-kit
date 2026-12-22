import { expect, it } from 'bun:test';
import { Database } from 'bun:sqlite';
import { unlinkSync } from 'node:fs';
import {
  makeSqliteDbUrlForTests,
  SqlDatabaseAdapter,
} from '../../../src/runtime/database/sql-database-adapter.ts';

it('reports only pending and expired lease age without returning payloads', async () => {
  const url = makeSqliteDbUrlForTests();
  const path = url.slice(5);
  const adapter = new SqlDatabaseAdapter({ provider: 'sqlite', url });
  await adapter.connect();
  await adapter.migrate();
  const raw = new Database(path);
  try {
    expect(await adapter.getOldestClaimableSettlementJobAgeMs()).toBeNull();
    const insert = raw.prepare(
      "INSERT INTO settlement_jobs (id, operation_id, payload_ref, status, created_at, updated_at, lease_expires_at) VALUES (?, ?, 'private', ?, ?, ?, ?)",
    );
    const old = new Date(Date.now() - 60000).toISOString();
    const newer = new Date(Date.now() - 10000).toISOString();
    const future = new Date(Date.now() + 60000).toISOString();
    insert.run('active', 'active', 'processing', old, old, future);
    insert.run('done', 'done', 'completed', old, old, null);
    insert.run('deferred', 'deferred', 'pending', old, old, null);
    raw.prepare('UPDATE settlement_jobs SET eligible_at = ? WHERE id = ?').run(future, 'deferred');
    expect(await adapter.getOldestClaimableSettlementJobAgeMs()).toBeNull();
    insert.run('pending', 'pending', 'pending', newer, newer, null);
    expect(await adapter.getOldestClaimableSettlementJobAgeMs()).toBeGreaterThanOrEqual(10000);
    insert.run('expired', 'expired', 'processing', old, old, old);
    expect(await adapter.getOldestClaimableSettlementJobAgeMs()).toBeGreaterThanOrEqual(60000);
  } finally {
    raw.close();
    await adapter.disconnect();
    try {
      unlinkSync(path);
    } catch {
      /* Already removed. */
    }
  }
});
