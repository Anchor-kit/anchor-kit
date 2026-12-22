import {
  makeSqliteDbUrlForTests,
  SqlDatabaseAdapter,
} from '@/runtime/database/sql-database-adapter.ts';
import { Database } from 'bun:sqlite';
import { unlinkSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

interface FakePostgresQuery {
  sql: string;
  values?: unknown[];
}

/** Advisory lock traffic is tracked separately from migration SQL. */
function isAdvisoryLockQuery(sql: string): boolean {
  return sql.includes('pg_advisory_lock') || sql.includes('pg_advisory_unlock');
}

/**
 * A delayed fake PostgreSQL client. Each query records itself and resolves after
 * a short delay so concurrent migration sequences would visibly interleave.
 */
function createDelayedFakePostgres(delayMs = 5) {
  const queries: FakePostgresQuery[] = [];
  const advisoryQueries: string[] = [];
  const appliedMigrations = new Set<string>();
  let inFlight = 0;
  let maxInFlight = 0;

  return {
    queries,
    advisoryQueries,
    get maxInFlight() {
      return maxInFlight;
    },
    async query(sql: string, values?: unknown[]) {
      if (isAdvisoryLockQuery(sql)) {
        advisoryQueries.push(sql);
        return { rows: [] };
      }
      queries.push({ sql, values });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      inFlight -= 1;
      if (sql.startsWith('INSERT INTO anchor_kit_migrations')) {
        appliedMigrations.add(String(values?.[0]));
      }
      const rows = sql.startsWith('SELECT name FROM anchor_kit_migrations')
        ? Array.from(appliedMigrations, (name) => ({ name }))
        : [];
      return { rows };
    },
    async end() {
      // no-op
    },
  };
}

/** A fake PostgreSQL client whose next migration query rejects on demand. */
function createFailingFakePostgres() {
  const queries: FakePostgresQuery[] = [];
  const advisoryQueries: string[] = [];
  let failure: Error | null = null;

  return {
    queries,
    advisoryQueries,
    failNextMigration(error: Error) {
      failure = error;
    },
    async query(sql: string, values?: unknown[]) {
      if (isAdvisoryLockQuery(sql)) {
        advisoryQueries.push(sql);
        return { rows: [] };
      }
      queries.push({ sql, values });
      if (failure) {
        const error = failure;
        failure = null;
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, 1));
      return { rows: [] as Record<string, unknown>[] };
    },
    async end() {
      // no-op
    },
  };
}

function attachPostgresClient(adapter: SqlDatabaseAdapter, client: unknown): SqlDatabaseAdapter {
  (adapter as unknown as { postgres: unknown }).postgres = client;
  return adapter;
}

describe('Concurrent database migrations (#600)', () => {
  it('runs a single migration sequence for concurrent callers', async () => {
    const adapter = new SqlDatabaseAdapter({
      provider: 'postgres',
      url: 'postgres://fake',
    });
    const client = createDelayedFakePostgres();
    attachPostgresClient(adapter, client);

    await Promise.all(Array.from({ length: 10 }, () => adapter.migrate()));

    expect(
      client.queries.filter((query) => query.sql.startsWith('INSERT INTO anchor_kit_migrations')),
    ).toHaveLength(12);
    expect(client.maxInFlight).toBe(1);
  });

  it('returns the same result to every concurrent caller', async () => {
    const adapter = new SqlDatabaseAdapter({
      provider: 'postgres',
      url: 'postgres://fake',
    });
    const client = createDelayedFakePostgres();
    attachPostgresClient(adapter, client);

    const results = await Promise.all(Array.from({ length: 5 }, () => adapter.migrate()));

    expect(results).toEqual([undefined, undefined, undefined, undefined, undefined]);
    expect(
      client.queries.filter((query) => query.sql.startsWith('INSERT INTO anchor_kit_migrations')),
    ).toHaveLength(12);
  });

  it('serializes SQLite migration calls into a single sequence', async () => {
    const sqliteUrl = makeSqliteDbUrlForTests();
    const dbPath = sqliteUrl.slice('file:'.length);
    const adapter = new SqlDatabaseAdapter({ provider: 'sqlite', url: sqliteUrl });

    try {
      await adapter.connect();

      const sqlite = (adapter as unknown as { sqlite: Database }).sqlite;
      await Promise.all(Array.from({ length: 5 }, () => adapter.migrate()));

      const applied = sqlite
        .prepare('SELECT name FROM anchor_kit_migrations ORDER BY name')
        .all() as Array<{ name: string }>;
      expect(applied.map((row) => row.name)).toEqual([
        'core:001-initial-schema',
        'core:002-idempotency-status',
        'core:003-current-runtime-tables',
        'core:004-settlement-job-leases',
        'core:005-webhook-recovery-result',
        'core:006-refund-operations',
        'core:007-stellar-sequence-leases',
        'core:008-stellar-sequence-operations',
        'core:009-interactive-sessions',
        'core:010-settlement-retry-eligibility',
        'core:011-transaction-transition-audit',
        'core:012-rail-checkout',
      ]);

      // The schema is usable after the shared migration.
      await adapter.insertAuthChallenge({
        id: 'single-flight-challenge',
        account: 'GB7W6F6S6LFQXCNHZVKI53ZJHULPF4E66YW2LJ3F4PAEPGZF5FY2B7ZB',
        challenge: 'single-flight-test',
        expiresAt: '2099-12-31T23:59:59.000Z',
      });
      await expect(adapter.getAuthChallengeByChallenge('single-flight-test')).resolves.toEqual(
        expect.objectContaining({ id: 'single-flight-challenge' }),
      );
    } finally {
      await adapter.disconnect();
      try {
        unlinkSync(dbPath);
      } catch {
        // Ignore cleanup errors when SQLite did not create a file.
      }
    }
  });

  it('rejects every concurrent caller when the migration fails', async () => {
    const adapter = new SqlDatabaseAdapter({
      provider: 'postgres',
      url: 'postgres://fake',
    });
    const client = createFailingFakePostgres();
    attachPostgresClient(adapter, client);
    client.failNextMigration(new Error('migration exploded'));

    const results = await Promise.allSettled(Array.from({ length: 5 }, () => adapter.migrate()));

    expect(results.every((result) => result.status === 'rejected')).toBe(true);
    results.forEach((result) => {
      if (result.status === 'rejected') {
        expect(result.reason).toBeInstanceOf(Error);
        expect((result.reason as Error).message).toBe('migration exploded');
      }
    });
  });

  it('allows a retry after a failed migration instead of caching failure', async () => {
    const adapter = new SqlDatabaseAdapter({
      provider: 'postgres',
      url: 'postgres://fake',
    });
    const client = createFailingFakePostgres();
    attachPostgresClient(adapter, client);

    client.failNextMigration(new Error('transient failure'));
    await expect(adapter.migrate()).rejects.toThrow('transient failure');
    expect(client.queries).toHaveLength(1);

    await expect(adapter.migrate()).resolves.toBeUndefined();
    expect(
      client.queries.filter((query) => query.sql.startsWith('INSERT INTO anchor_kit_migrations')),
    ).toHaveLength(12);
  });

  it('lets a fresh caller retry once the in-flight migration has settled', async () => {
    const adapter = new SqlDatabaseAdapter({
      provider: 'postgres',
      url: 'postgres://fake',
    });
    const client = createDelayedFakePostgres();
    attachPostgresClient(adapter, client);

    const first = adapter.migrate();
    const second = adapter.migrate();
    await Promise.all([first, second]);

    // A later call reads the persisted migration records and skips applied work.
    await adapter.migrate();
    expect(
      client.queries.filter((query) => query.sql.startsWith('INSERT INTO anchor_kit_migrations')),
    ).toHaveLength(12);
    expect(
      client.queries.filter((query) =>
        query.sql.startsWith('SELECT name FROM anchor_kit_migrations'),
      ),
    ).toHaveLength(2);
  });

  it('holds one PostgreSQL advisory lock around the whole migration sequence', async () => {
    const adapter = new SqlDatabaseAdapter({
      provider: 'postgres',
      url: 'postgres://fake',
    });
    const client = createDelayedFakePostgres();
    attachPostgresClient(adapter, client);

    await Promise.all(Array.from({ length: 3 }, () => adapter.migrate()));

    expect(client.advisoryQueries).toHaveLength(2);
    expect(client.advisoryQueries[0]).toContain('pg_advisory_lock');
    expect(client.advisoryQueries[1]).toContain('pg_advisory_unlock');
    expect(client.queries[0]?.sql).toContain('CREATE TABLE IF NOT EXISTS anchor_kit_migrations');
  });

  it('releases the PostgreSQL advisory lock after a failed migration', async () => {
    const adapter = new SqlDatabaseAdapter({
      provider: 'postgres',
      url: 'postgres://fake',
    });
    const client = createFailingFakePostgres();
    attachPostgresClient(adapter, client);
    client.failNextMigration(new Error('transient failure'));

    await expect(adapter.migrate()).rejects.toThrow('transient failure');
    expect(client.advisoryQueries).toHaveLength(2);
    expect(client.advisoryQueries[0]).toContain('pg_advisory_lock');
    expect(client.advisoryQueries[1]).toContain('pg_advisory_unlock');

    await expect(adapter.migrate()).resolves.toBeUndefined();
    expect(client.advisoryQueries).toHaveLength(4);
    expect(client.advisoryQueries[2]).toContain('pg_advisory_lock');
    expect(client.advisoryQueries[3]).toContain('pg_advisory_unlock');
  });
});
