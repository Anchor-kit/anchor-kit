import { validateTransactionHistory } from './transaction-history.ts';
import { ConfigError, MalformedPersistedDataError, ValidationError } from '../../core/errors.ts';
import type {
  AuthChallengeRecord,
  ConfirmSettlementResult,
  DatabaseAdapter,
  IdempotencyRecord,
  InteractiveSessionRecord,
  InteractiveTransactionRecord,
  InteractiveTransactionIdentifier,
  TransactionHistoryQuery,
  ReconciledRailPaymentResult,
  RefundRecord,
  TransactionTransitionResult,
  SettlementJobRecord,
  SettlementJobLease,
  StellarSequenceLease,
  WatcherTaskRecord,
  WebhookEventRecord,
} from '@/runtime/interfaces.ts';
import type { PaymentRailOperation } from '@/types/transaction.ts';
import { parseRecoveredOperation } from '@/runtime/webhooks/recovery-result.ts';
import type { Customer } from '@/types/customer.ts';
import { getAllowedNextTransactionStatuses } from '@/types/transaction-status.ts';
import Big from 'big.js';
import type { FrameworkConfig } from '@/types/config.ts';
import type { SchemaMigration, SchemaMigrationContext } from '@/types/foundation.ts';
import { installTransitionAudit } from './transition-audit-migration.ts';
import type { TransactionTransitionAudit } from '@/runtime/interfaces.ts';
import { reportMigration, type MigrationDiagnosticSink } from '@/services/migration-diagnostics.ts';
import { isTransactionStatus, type TransactionStatus } from '@/types/transaction-status.ts';
import type { Database } from 'bun:sqlite';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { serializeRefunds } from '@/services/refund-serialization.ts';

type SqliteLike = Database;
type SqliteStatement = ReturnType<SqliteLike['prepare']>;

interface PostgresClient {
  connect(): Promise<void>;
  end(): Promise<void>;
  query<T extends Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: T[]; rowCount?: number }>;
}

type PostgresClientConstructor = new (config: { connectionString: string }) => PostgresClient;

const SQLITE_FILE_PREFIX = 'file:';
const SQLITE_URL_PREFIX = 'sqlite:';
const sqliteMigrationLocks = new Map<string, Promise<void>>();

/**
 * Versioned migration applied to the webhook_events table.
 *
 * Attempt identity, processing lease and stable operation key columns let a
 * retried callback be traced and claimed without confusing an old execution
 * owner with a new one. The version is recorded in `schema_migrations` so the
 * migration is applied exactly once per database.
 */
export const WEBHOOK_ATTEMPT_MIGRATION_VERSION = '20240101000000_webhook_attempt_identity';

export const WEBHOOK_ATTEMPT_COLUMNS: readonly string[] = [
  'attempt_id',
  'attempt_number',
  'lease_owner',
  'lease_expires_at',
  'operation_key',
];

const WEBHOOK_ATTEMPT_SQLITE_DDL: readonly string[] = [
  'ALTER TABLE webhook_events ADD COLUMN attempt_id TEXT',
  'ALTER TABLE webhook_events ADD COLUMN attempt_number INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE webhook_events ADD COLUMN lease_owner TEXT',
  'ALTER TABLE webhook_events ADD COLUMN lease_expires_at TEXT',
  'ALTER TABLE webhook_events ADD COLUMN operation_key TEXT',
];

const WEBHOOK_ATTEMPT_POSTGRES_DDL: readonly string[] = [
  'ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS attempt_id TEXT',
  'ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS attempt_number INTEGER NOT NULL DEFAULT 0',
  'ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS lease_owner TEXT',
  'ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS lease_expires_at TIMESTAMPTZ',
  'ALTER TABLE webhook_events ADD COLUMN IF NOT EXISTS operation_key TEXT',
];

/**
 * Journal mode requested for file-backed SQLite databases.
 *
 * WAL lets readers keep working while a single writer commits, so the webhook,
 * watcher, and idempotency writes that overlap during normal anchor operation
 * queue behind each other instead of failing. SQLite stores the journal mode in
 * the database file itself, so applying it once on connect also covers later
 * connections to the same file.
 */
export const SQLITE_JOURNAL_MODE = 'WAL';

/**
 * How long a blocked SQLite writer waits for a competing lock before giving up
 * with SQLITE_BUSY. Overlapping writes are short-lived, so a retry window
 * absorbs lock contention that would otherwise surface as avoidable errors.
 */
export const SQLITE_BUSY_TIMEOUT_MS = 5000;

/**
 * Indexes supporting watcher polling, retention cleanup, and interactive
 * session lookups.
 *
 * Watcher polling filters `watcher_tasks` by `status` and orders by
 * `created_at`, while retention deletes rows by `created_at` combined with a
 * `status` filter. The same shape applies to `webhook_events`. Auth challenges
 * are pruned by `expires_at`, and idempotency keys by `created_at`. Each index
 * is created with `IF NOT EXISTS` so migrations stay repeatable on both fresh
 * and already-migrated databases.
 *
 * Interactive sessions are loaded by id on every gated request, and are also
 * looked up by transaction when a hosted flow is resumed, so both columns are
 * indexed.
 */
export const SQLITE_INDEX_STATEMENTS: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS idx_watcher_tasks_status_created_at ON watcher_tasks (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_webhook_events_status_created_at ON webhook_events (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_webhook_events_operation_key ON webhook_events (operation_key)',
  'CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires_at ON auth_challenges (expires_at)',
  'CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created_at ON idempotency_keys (created_at)',
  'CREATE INDEX IF NOT EXISTS idx_settlement_jobs_status_created_at ON settlement_jobs (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_interactive_sessions_transaction_id ON interactive_sessions (transaction_id)',
  'CREATE INDEX IF NOT EXISTS idx_interactive_sessions_expires_at ON interactive_sessions (expires_at)',
];

export const POSTGRES_INDEX_STATEMENTS: readonly string[] = [
  'CREATE INDEX IF NOT EXISTS idx_watcher_tasks_status_created_at ON watcher_tasks (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_webhook_events_status_created_at ON webhook_events (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_webhook_events_operation_key ON webhook_events (operation_key)',
  'CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires_at ON auth_challenges (expires_at)',
  'CREATE INDEX IF NOT EXISTS idx_idempotency_keys_created_at ON idempotency_keys (created_at)',
  'CREATE INDEX IF NOT EXISTS idx_settlement_jobs_status_created_at ON settlement_jobs (status, created_at)',
  'CREATE INDEX IF NOT EXISTS idx_interactive_sessions_transaction_id ON interactive_sessions (transaction_id)',
  'CREATE INDEX IF NOT EXISTS idx_interactive_sessions_expires_at ON interactive_sessions (expires_at)',
];

const CORE_MIGRATIONS: readonly SchemaMigration[] = [
  {
    name: 'core:001-initial-schema',
    async up({ dialect, execute }) {
      await execute(
        dialect === 'sqlite'
          ? `
            CREATE TABLE IF NOT EXISTS auth_challenges (
              id TEXT PRIMARY KEY,
              account TEXT NOT NULL,
              challenge TEXT NOT NULL UNIQUE,
              expires_at TEXT NOT NULL,
              consumed_at TEXT,
              created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS interactive_transactions (
              id TEXT PRIMARY KEY,
              account TEXT NOT NULL,
              kind TEXT NOT NULL,
              asset_code TEXT NOT NULL,
              amount TEXT NOT NULL,
              amount_in TEXT,
              amount_out TEXT,
              amount_fee TEXT,
              currency TEXT,
              rail_reference TEXT,
              stellar_transaction_hash TEXT,
              stellar_signed_xdr TEXT,
              status TEXT NOT NULL,
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS idempotency_keys (
              id TEXT PRIMARY KEY,
              scope TEXT NOT NULL,
              idempotency_key TEXT NOT NULL,
              request_hash TEXT NOT NULL,
              status_code INTEGER NOT NULL,
              response_body TEXT NOT NULL,
              created_at TEXT NOT NULL,
              UNIQUE(scope, idempotency_key)
            );
            CREATE TABLE IF NOT EXISTS webhook_events (
              id TEXT PRIMARY KEY,
              event_id TEXT NOT NULL,
              provider TEXT NOT NULL,
              payload TEXT NOT NULL,
              status TEXT NOT NULL,
              error_message TEXT,
              processed_at TEXT,
              created_at TEXT NOT NULL,
              attempt_id TEXT,
              attempt_number INTEGER NOT NULL DEFAULT 0,
              lease_owner TEXT,
              lease_expires_at TEXT,
              operation_key TEXT,
              UNIQUE(provider, event_id)
            );
            CREATE TABLE IF NOT EXISTS watcher_tasks (
              id TEXT PRIMARY KEY,
              watcher_name TEXT NOT NULL,
              payload TEXT NOT NULL,
              status TEXT NOT NULL,
              error_message TEXT,
              processed_at TEXT,
              created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS customers (
              id TEXT PRIMARY KEY,
              email_address TEXT,
              phone_number TEXT,
              kyc_data TEXT,
              created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS customer_accounts (
              account_id TEXT PRIMARY KEY,
              customer_id TEXT NOT NULL REFERENCES customers(id),
              created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settlement_jobs (
              id TEXT PRIMARY KEY,
              operation_id TEXT NOT NULL UNIQUE,
              payload_ref TEXT NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS interactive_sessions (
              id TEXT PRIMARY KEY,
              account TEXT NOT NULL,
              transaction_id TEXT NOT NULL REFERENCES interactive_transactions(id),
              actions TEXT NOT NULL,
              consumed_actions TEXT NOT NULL DEFAULT '[]',
              expires_at TEXT NOT NULL,
              revoked_at TEXT,
              created_at TEXT NOT NULL
            );
          `
          : `
            CREATE TABLE IF NOT EXISTS auth_challenges (
              id TEXT PRIMARY KEY,
              account TEXT NOT NULL,
              challenge TEXT NOT NULL UNIQUE,
              expires_at TIMESTAMPTZ NOT NULL,
              consumed_at TIMESTAMPTZ,
              created_at TIMESTAMPTZ NOT NULL
            );
            CREATE TABLE IF NOT EXISTS interactive_transactions (
              id TEXT PRIMARY KEY,
              account TEXT NOT NULL,
              kind TEXT NOT NULL,
              asset_code TEXT NOT NULL,
              amount TEXT NOT NULL,
              amount_in TEXT,
              amount_out TEXT,
              amount_fee TEXT,
              currency TEXT,
              rail_reference TEXT,
              stellar_transaction_hash TEXT,
              stellar_signed_xdr TEXT,
              status TEXT NOT NULL,
              created_at TIMESTAMPTZ NOT NULL,
              updated_at TIMESTAMPTZ NOT NULL
            );
            CREATE TABLE IF NOT EXISTS idempotency_keys (
              id TEXT PRIMARY KEY,
              scope TEXT NOT NULL,
              idempotency_key TEXT NOT NULL,
              request_hash TEXT NOT NULL,
              status_code INTEGER NOT NULL,
              response_body TEXT NOT NULL,
              created_at TIMESTAMPTZ NOT NULL,
              UNIQUE(scope, idempotency_key)
            );
            CREATE TABLE IF NOT EXISTS webhook_events (
              id TEXT PRIMARY KEY,
              event_id TEXT NOT NULL,
              provider TEXT NOT NULL,
              payload JSONB NOT NULL,
              status TEXT NOT NULL,
              error_message TEXT,
              processed_at TIMESTAMPTZ,
              created_at TIMESTAMPTZ NOT NULL,
              attempt_id TEXT,
              attempt_number INTEGER NOT NULL DEFAULT 0,
              lease_owner TEXT,
              lease_expires_at TIMESTAMPTZ,
              operation_key TEXT,
              UNIQUE(provider, event_id)
            );
            CREATE TABLE IF NOT EXISTS watcher_tasks (
              id TEXT PRIMARY KEY,
              watcher_name TEXT NOT NULL,
              payload JSONB NOT NULL,
              status TEXT NOT NULL,
              error_message TEXT,
              processed_at TIMESTAMPTZ,
              created_at TIMESTAMPTZ NOT NULL
            );
            CREATE TABLE IF NOT EXISTS customers (
              id TEXT PRIMARY KEY,
              email_address TEXT,
              phone_number TEXT,
              kyc_data JSONB,
              created_at BIGINT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS customer_accounts (
              account_id TEXT PRIMARY KEY,
              customer_id TEXT NOT NULL REFERENCES customers(id),
              created_at BIGINT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settlement_jobs (
              id TEXT PRIMARY KEY,
              operation_id TEXT NOT NULL UNIQUE,
              payload_ref TEXT NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
              created_at TIMESTAMPTZ NOT NULL,
              updated_at TIMESTAMPTZ NOT NULL
            );
            CREATE TABLE IF NOT EXISTS interactive_sessions (
              id TEXT PRIMARY KEY,
              account TEXT NOT NULL,
              transaction_id TEXT NOT NULL REFERENCES interactive_transactions(id),
              actions JSONB NOT NULL,
              consumed_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
              expires_at TIMESTAMPTZ NOT NULL,
              revoked_at TIMESTAMPTZ,
              created_at TIMESTAMPTZ NOT NULL
            );
          `,
      );

      const indexes = dialect === 'sqlite' ? SQLITE_INDEX_STATEMENTS : POSTGRES_INDEX_STATEMENTS;
      for (const statement of indexes) {
        if (statement.includes('idx_webhook_events_operation_key')) continue;
        await execute(statement);
      }
    },
  },
  {
    name: 'core:002-idempotency-status',
    async up({ execute, hasColumn }) {
      if (!(await hasColumn('idempotency_keys', 'status'))) {
        await execute(
          "ALTER TABLE idempotency_keys ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'",
        );
      }
    },
  },
  {
    name: 'core:003-current-runtime-tables',
    async up({ dialect, execute }) {
      await execute(
        dialect === 'sqlite'
          ? `
            CREATE TABLE IF NOT EXISTS customers (
              id TEXT PRIMARY KEY,
              email_address TEXT,
              phone_number TEXT,
              kyc_data TEXT,
              created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS customer_accounts (
              account_id TEXT PRIMARY KEY,
              customer_id TEXT NOT NULL REFERENCES customers(id),
              created_at INTEGER NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settlement_jobs (
              id TEXT PRIMARY KEY,
              operation_id TEXT NOT NULL UNIQUE,
              payload_ref TEXT NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
              created_at TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
          `
          : `
            CREATE TABLE IF NOT EXISTS customers (
              id TEXT PRIMARY KEY,
              email_address TEXT,
              phone_number TEXT,
              kyc_data JSONB,
              created_at BIGINT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS customer_accounts (
              account_id TEXT PRIMARY KEY,
              customer_id TEXT NOT NULL REFERENCES customers(id),
              created_at BIGINT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS settlement_jobs (
              id TEXT PRIMARY KEY,
              operation_id TEXT NOT NULL UNIQUE,
              payload_ref TEXT NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('pending', 'processing', 'completed', 'failed')),
              created_at TIMESTAMPTZ NOT NULL,
              updated_at TIMESTAMPTZ NOT NULL
            );
          `,
      );
    },
  },
  {
    name: 'core:004-settlement-job-leases',
    async up({ dialect, execute, hasColumn }) {
      const columns = [
        ['lease_owner', 'TEXT'],
        ['lease_token', 'TEXT'],
        ['lease_expires_at', dialect === 'sqlite' ? 'TEXT' : 'TIMESTAMPTZ'],
        ['lease_attempt', 'INTEGER NOT NULL DEFAULT 0'],
      ] as const;
      for (const [name, type] of columns) {
        if (!(await hasColumn('settlement_jobs', name))) {
          await execute(`ALTER TABLE settlement_jobs ADD COLUMN ${name} ${type}`);
        }
      }
    },
  },
  {
    name: 'core:010-settlement-retry-eligibility',
    async up({ dialect, execute, hasColumn }) {
      if (!(await hasColumn('settlement_jobs', 'eligible_at'))) {
        await execute(
          `ALTER TABLE settlement_jobs ADD COLUMN eligible_at ${dialect === 'sqlite' ? 'TEXT' : 'TIMESTAMPTZ'}`,
        );
      }
    },
  },
  {
    name: 'core:005-webhook-recovery-result',
    async up({ dialect, execute, hasColumn }) {
      if (!(await hasColumn('webhook_events', 'recovery_result'))) {
        await execute(
          `ALTER TABLE webhook_events ADD COLUMN recovery_result ${dialect === 'sqlite' ? 'TEXT' : 'JSONB'}`,
        );
      }
      // Existing unfinished events may already have caused an external effect.
      await execute(
        "UPDATE webhook_events SET attempt_number = 1 WHERE attempt_number = 0 AND status IN ('pending', 'failed', 'unresolved')",
      );
    },
  },
  {
    name: 'core:006-refund-operations',
    async up({ execute }) {
      await execute(`CREATE TABLE IF NOT EXISTS refund_operations (
        operation_id TEXT PRIMARY KEY,
        transaction_id TEXT NOT NULL REFERENCES interactive_transactions(id),
        payment_id TEXT NOT NULL,
        payment_id_type TEXT NOT NULL CHECK (payment_id_type IN ('stellar', 'external')),
        amount TEXT NOT NULL,
        fee TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed'))
      )`);
      await execute(
        'CREATE INDEX IF NOT EXISTS idx_refund_operations_transaction ON refund_operations (transaction_id)',
      );
    },
  },
  {
    name: 'core:007-stellar-sequence-leases',
    async up({ dialect, execute }) {
      await execute(
        dialect === 'sqlite'
          ? `CREATE TABLE IF NOT EXISTS stellar_sequence_leases (
              account_id TEXT PRIMARY KEY,
              last_sequence INTEGER NOT NULL CHECK (last_sequence > 0),
              operation_id TEXT,
              payload_hash TEXT,
              lease_owner TEXT,
              lease_token TEXT,
              lease_expires_at TEXT,
              lease_attempt INTEGER NOT NULL DEFAULT 0,
              CHECK ((operation_id IS NULL AND payload_hash IS NULL AND lease_owner IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL) OR
                (operation_id IS NOT NULL AND payload_hash IS NOT NULL AND lease_owner IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
            )`
          : `CREATE TABLE IF NOT EXISTS stellar_sequence_leases (
              account_id TEXT PRIMARY KEY,
              last_sequence BIGINT NOT NULL CHECK (last_sequence > 0),
              operation_id TEXT,
              payload_hash TEXT,
              lease_owner TEXT,
              lease_token TEXT,
              lease_expires_at TIMESTAMPTZ,
              lease_attempt INTEGER NOT NULL DEFAULT 0,
              CHECK ((operation_id IS NULL AND payload_hash IS NULL AND lease_owner IS NULL AND lease_token IS NULL AND lease_expires_at IS NULL) OR
                (operation_id IS NOT NULL AND payload_hash IS NOT NULL AND lease_owner IS NOT NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL))
            )`,
      );
      await execute(
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_stellar_sequence_operation ON stellar_sequence_leases (operation_id) WHERE operation_id IS NOT NULL',
      );
    },
  },
  {
    name: 'core:008-stellar-sequence-operations',
    async up({ dialect, execute }) {
      await execute(
        dialect === 'sqlite'
          ? `CREATE TABLE IF NOT EXISTS stellar_account_sequences (
              account_id TEXT PRIMARY KEY,
              last_sequence INTEGER NOT NULL CHECK (last_sequence >= 0),
              active_operation_id TEXT,
              lease_owner TEXT,
              lease_token TEXT,
              lease_expires_at TEXT
            );
            CREATE TABLE IF NOT EXISTS stellar_sequence_operations (
              operation_id TEXT PRIMARY KEY,
              account_id TEXT NOT NULL REFERENCES stellar_account_sequences(account_id),
              payload_hash TEXT NOT NULL,
              sequence INTEGER NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
              lease_owner TEXT NOT NULL,
              lease_token TEXT NOT NULL,
              lease_expires_at TEXT NOT NULL,
              lease_attempt INTEGER NOT NULL DEFAULT 1
            );
            CREATE INDEX IF NOT EXISTS idx_stellar_sequence_operations_account ON stellar_sequence_operations (account_id, sequence);`
          : `CREATE TABLE IF NOT EXISTS stellar_account_sequences (
              account_id TEXT PRIMARY KEY,
              last_sequence BIGINT NOT NULL CHECK (last_sequence >= 0),
              active_operation_id TEXT,
              lease_owner TEXT,
              lease_token TEXT,
              lease_expires_at TIMESTAMPTZ
            );
            CREATE TABLE IF NOT EXISTS stellar_sequence_operations (
              operation_id TEXT PRIMARY KEY,
              account_id TEXT NOT NULL REFERENCES stellar_account_sequences(account_id),
              payload_hash TEXT NOT NULL,
              sequence BIGINT NOT NULL,
              status TEXT NOT NULL CHECK (status IN ('pending', 'completed')),
              lease_owner TEXT NOT NULL,
              lease_token TEXT NOT NULL,
              lease_expires_at TIMESTAMPTZ NOT NULL,
              lease_attempt INTEGER NOT NULL DEFAULT 1
            );
            CREATE INDEX IF NOT EXISTS idx_stellar_sequence_operations_account ON stellar_sequence_operations (account_id, sequence);`,
      );
    },
  },
  {
    name: 'core:009-interactive-sessions',
    async up({ dialect, execute }) {
      await execute(
        dialect === 'sqlite'
          ? `CREATE TABLE IF NOT EXISTS interactive_sessions (
              id TEXT PRIMARY KEY,
              account TEXT NOT NULL,
              transaction_id TEXT NOT NULL REFERENCES interactive_transactions(id),
              actions TEXT NOT NULL,
              consumed_actions TEXT NOT NULL DEFAULT '[]',
              expires_at TEXT NOT NULL,
              revoked_at TEXT,
              created_at TEXT NOT NULL
            )`
          : `CREATE TABLE IF NOT EXISTS interactive_sessions (
              id TEXT PRIMARY KEY,
              account TEXT NOT NULL,
              transaction_id TEXT NOT NULL REFERENCES interactive_transactions(id),
              actions JSONB NOT NULL,
              consumed_actions JSONB NOT NULL DEFAULT '[]'::jsonb,
              expires_at TIMESTAMPTZ NOT NULL,
              revoked_at TIMESTAMPTZ,
              created_at TIMESTAMPTZ NOT NULL
            )`,
      );
    },
  },
  { name: 'core:011-transaction-transition-audit', up: installTransitionAudit },
  {
    name: 'core:012-rail-checkout',
    async up({ execute }) {
      await execute('ALTER TABLE interactive_transactions ADD COLUMN rail_checkout_url TEXT');
      await execute('ALTER TABLE interactive_transactions ADD COLUMN rail_provider_reference TEXT');
    },
  },
];

function nowIso(): string {
  return new Date().toISOString();
}

function toSqlitePath(url: string): string {
  if (url.startsWith(SQLITE_FILE_PREFIX)) {
    return url.slice(SQLITE_FILE_PREFIX.length);
  }
  if (url.startsWith(SQLITE_URL_PREFIX)) {
    return url.slice(SQLITE_URL_PREFIX.length);
  }
  return url;
}

/**
 * In-memory databases keep SQLite's `memory` journal mode and share no file for
 * connections to coordinate on, so WAL does not apply to them. Both the plain
 * `:memory:` form and URI forms such as `file::memory:` or `?mode=memory` are
 * recognised so in-memory test databases keep working unchanged.
 */
function isInMemorySqlite(path: string): boolean {
  return path.includes(':memory:') || path.includes('mode=memory');
}

async function withSqliteMigrationLock<T>(key: string, migrate: () => Promise<T>): Promise<T> {
  const previous = sqliteMigrationLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  sqliteMigrationLocks.set(key, current);
  await previous;

  try {
    return await migrate();
  } finally {
    release();
    if (sqliteMigrationLocks.get(key) === current) {
      sqliteMigrationLocks.delete(key);
    }
  }
}

/**
 * Advisory lock identifiers for PostgreSQL migrations.
 *
 * The key is derived from the database and current schema so independent
 * adapter connections targeting the same database serialize their migrations,
 * while unrelated databases in the same cluster do not block each other.
 */
const POSTGRES_MIGRATION_LOCK_SQL =
  "SELECT pg_advisory_lock(hashtext(current_database() || ':' || COALESCE(current_schema(), ''))::bigint)";
const POSTGRES_MIGRATION_UNLOCK_SQL =
  "SELECT pg_advisory_unlock(hashtext(current_database() || ':' || COALESCE(current_schema(), ''))::bigint)";

/**
 * Serializes PostgreSQL migrations across connections and processes.
 *
 * The lock is session scoped so it survives the per-migration BEGIN/COMMIT
 * pairs and also covers the metadata bootstrap and post-migration DDL passes.
 * It is always released in `finally`, including after a failed migration, so a
 * later caller can re-read the migration records and retry the work.
 */
async function withPostgresMigrationLock<T>(
  client: PostgresClient,
  migrate: () => Promise<T>,
): Promise<T> {
  await client.query(POSTGRES_MIGRATION_LOCK_SQL);
  try {
    return await migrate();
  } finally {
    try {
      await client.query(POSTGRES_MIGRATION_UNLOCK_SQL);
    } catch {
      // A broken connection releases session locks on its own. Never let
      // unlock cleanup hide the original migration error.
    }
  }
}

/**
 * Applies the concurrency settings to a freshly opened SQLite connection.
 *
 * `busy_timeout` applies to every connection, including in-memory ones, while
 * the WAL journal mode is only requested for file-backed databases.
 */
function configureSqliteConnection(database: SqliteLike, path: string): void {
  database.exec(`PRAGMA busy_timeout = ${SQLITE_BUSY_TIMEOUT_MS};`);

  if (isInMemorySqlite(path)) {
    return;
  }

  database.exec(`PRAGMA journal_mode = ${SQLITE_JOURNAL_MODE};`);
}

function trackSqliteStatements(database: SqliteLike): () => void {
  const statements = new Set<WeakRef<SqliteStatement>>();
  const finalizer = new FinalizationRegistry<WeakRef<SqliteStatement>>((reference) => {
    statements.delete(reference);
  });
  const trackedDatabase = database as unknown as { prepare(sql: string): SqliteStatement };
  const prepare = trackedDatabase.prepare.bind(trackedDatabase);
  let preparationsSinceSweep = 0;

  const pruneCollectedStatements = (): void => {
    for (const reference of statements) {
      if (!reference.deref()) {
        statements.delete(reference);
        finalizer.unregister(reference);
      }
    }
  };

  trackedDatabase.prepare = (sql: string): SqliteStatement => {
    const statement = prepare(sql);
    const reference = new WeakRef(statement);
    statements.add(reference);
    finalizer.register(statement, reference, reference);
    preparationsSinceSweep += 1;
    if (preparationsSinceSweep >= 128) {
      pruneCollectedStatements();
      preparationsSinceSweep = 0;
    }
    return statement;
  };

  return () => {
    for (const reference of statements) {
      finalizer.unregister(reference);
      const statement = reference.deref();
      if (!statement) {
        continue;
      }

      try {
        statement.finalize();
      } catch (error) {
        void error;
      }
    }
    statements.clear();
  };
}

function parseJsonObject(value: unknown, parseSerializedText: boolean): Record<string, unknown> {
  let parsed = value;

  if (parseSerializedText && typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new MalformedPersistedDataError(
        `Malformed persisted JSON payload: ${error instanceof Error ? error.message : String(error)}`,
        { value: value.slice(0, 200) },
      );
    }
  }

  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (Object.getPrototypeOf(parsed) !== Object.prototype && Object.getPrototypeOf(parsed) !== null)
  ) {
    throw new MalformedPersistedDataError(
      'Persisted JSON payload must decode to a plain object; arrays and primitive values are not allowed.',
      { valueType: Array.isArray(parsed) ? 'array' : typeof parsed },
    );
  }

  return parsed as Record<string, unknown>;
}

function parseJsonStringArray(value: unknown, parseSerializedText: boolean): string[] {
  let parsed = value;
  if (parseSerializedText && typeof value === 'string') {
    try {
      parsed = JSON.parse(value);
    } catch (error) {
      throw new MalformedPersistedDataError(
        `Malformed persisted JSON array: ${error instanceof Error ? error.message : String(error)}`,
        { value: value.slice(0, 200) },
      );
    }
  }
  if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
    throw new MalformedPersistedDataError('Persisted session actions must be an array of strings');
  }
  return parsed;
}

function validateSchemaIdentifier(schema: string): string {
  if (schema.length > 63 || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(schema)) {
    throw new ConfigError(
      'Database schema must be a PostgreSQL identifier (1-63 ASCII letters, digits, or underscores; it cannot start with a digit)',
    );
  }
  return schema;
}

type PersistedTaskStatus = 'pending' | 'processed' | 'failed';
type PersistedWebhookStatus = PersistedTaskStatus | 'unresolved';

function parsePersistedTaskStatus(value: unknown): PersistedTaskStatus {
  if (value === 'pending' || value === 'processed' || value === 'failed') {
    return value;
  }

  throw new MalformedPersistedDataError('Invalid persisted watcher task status.');
}

function parsePersistedWebhookStatus(value: unknown): PersistedWebhookStatus {
  if (
    value === 'pending' ||
    value === 'processed' ||
    value === 'failed' ||
    value === 'unresolved'
  ) {
    return value;
  }

  throw new MalformedPersistedDataError('Invalid persisted webhook event status.');
}

/**
 * Regex used to inspect the persisted `webhook_events` SQL and detect whether
 * the composite `UNIQUE(provider, event_id)` constraint has been applied.
 *
 * Legacy databases have a single-column UNIQUE on `event_id`, which suppresses
 * legitimate cross-provider events that share an ID. The migration below
 * rebuilds the table once this pattern is absent.
 */
const WEBHOOK_COMPOSITE_UNIQUE_PATTERN = /UNIQUE\s*\(\s*provider\s*,\s*event_id\s*\)/i;

export class SqlDatabaseAdapter implements DatabaseAdapter {
  private readonly provider: FrameworkConfig['database']['provider'];
  private readonly url: string;
  private readonly schema: string | null;
  private sqlite: SqliteLike | null = null;
  private postgres: PostgresClient | null = null;
  private postgresClientConstructor: PostgresClientConstructor | null = null;
  private readonly migrations: readonly SchemaMigration[];
  private finalizeSqliteStatements: (() => void) | null = null;
  private connectPromise: Promise<void> | null = null;
  private disconnectPromise: Promise<void> | null = null;
  private migratePromise: Promise<void> | null = null;
  private appliedMigrationVersions: Set<string> | null = null;

  constructor(
    databaseConfig: FrameworkConfig['database'],
    migrations: readonly SchemaMigration[] = [],
    private readonly migrationDiagnostics?: MigrationDiagnosticSink,
  ) {
    this.provider = databaseConfig.provider;
    this.url = databaseConfig.url;
    this.migrations = migrations;
    this.schema =
      databaseConfig.schema !== undefined
        ? validateSchemaIdentifier(databaseConfig.schema)
        : this.provider === 'postgres'
          ? 'public'
          : null;
    if (this.provider === 'sqlite' && this.schema && this.schema !== 'main') {
      throw new ConfigError('SQLite only supports the default "main" database schema');
    }
  }

  public async connect(): Promise<void> {
    if (this.sqlite || this.postgres) {
      return;
    }

    if (this.connectPromise) {
      await this.connectPromise;
      return;
    }

    this.connectPromise = (async () => {
      try {
        if (this.provider === 'sqlite') {
          const path = toSqlitePath(this.url);
          const database = await loadSqliteDatabase(path);
          const finalizeStatements = trackSqliteStatements(database);

          try {
            configureSqliteConnection(database, path);
          } catch (error) {
            finalizeStatements();
            database.close();
            throw error;
          }

          this.sqlite = database;
          this.finalizeSqliteStatements = finalizeStatements;
          return;
        }

        if (this.provider === 'postgres') {
          const moduleName = 'pg';
          const pgModuleUnknown: unknown = await import(moduleName);
          const pgModule = pgModuleUnknown as { Client: PostgresClientConstructor };
          this.postgresClientConstructor = pgModule.Client;
          const client = new pgModule.Client({ connectionString: this.url });
          try {
            await client.connect();
            if (this.schema && this.schema !== 'public') {
              await client.query(`CREATE SCHEMA IF NOT EXISTS "${this.schema}"`);
            }
            await client.query(`SET search_path TO "${this.schema ?? 'public'}"`);
          } catch (error) {
            await client.end().catch(() => {});
            throw error;
          }
          this.postgres = client;
          return;
        }

        throw new ConfigError(`Unsupported database provider: ${this.provider}`);
      } catch (error) {
        this.sqlite = null;
        this.postgres = null;
        this.postgresClientConstructor = null;
        throw error;
      }
    })();

    try {
      await this.connectPromise;
    } finally {
      this.connectPromise = null;
    }
  }

  public async checkReadiness(): Promise<void> {
    if (this.sqlite) {
      this.sqlite.prepare('SELECT 1 FROM anchor_kit_migrations LIMIT 1').get();
      return;
    }
    if (this.postgres) {
      await this.postgres.query('SELECT 1 FROM anchor_kit_migrations LIMIT 1');
      return;
    }
    throw new ConfigError('Database not connected');
  }

  public async disconnect(): Promise<void> {
    if (!this.sqlite && !this.postgres) {
      return;
    }

    if (this.disconnectPromise) {
      await this.disconnectPromise;
      return;
    }

    this.disconnectPromise = (async () => {
      const sqlite = this.sqlite;
      const postgres = this.postgres;
      const postgresClientConstructor = this.postgresClientConstructor;
      const finalizeStatements = this.finalizeSqliteStatements;
      this.sqlite = null;
      this.postgres = null;
      this.postgresClientConstructor = null;
      this.finalizeSqliteStatements = null;

      try {
        if (sqlite) {
          finalizeStatements?.();
          sqlite.close();
        }

        if (postgres) {
          await postgres.end();
        }
      } catch (error) {
        this.sqlite = sqlite;
        this.postgres = postgres;
        this.postgresClientConstructor = postgresClientConstructor;
        this.finalizeSqliteStatements = finalizeStatements;
        throw error;
      }
    })();

    try {
      await this.disconnectPromise;
    } finally {
      this.disconnectPromise = null;
    }
  }

  public async migrate(): Promise<void> {
    if (this.migratePromise) {
      await this.migratePromise;
      return;
    }

    this.migratePromise = this.runMigrations();

    try {
      await this.migratePromise;
    } finally {
      // Clear the guard once the sequence settles so a failed migration can be
      // retried by the next caller instead of being cached as successful.
      this.migratePromise = null;
    }
  }

  private async runMigrations(): Promise<void> {
    const migrations = [...CORE_MIGRATIONS, ...this.migrations];
    const migrationNames = new Set<string>();
    for (const migration of migrations) {
      if (
        !migration.name.trim() ||
        typeof migration.up !== 'function' ||
        migrationNames.has(migration.name)
      ) {
        throw new ConfigError(`Invalid or duplicate database migration name: "${migration.name}"`);
      }
      migrationNames.add(migration.name);
    }

    if (this.sqlite) {
      const database = this.sqlite;
      await withSqliteMigrationLock(resolve(toSqlitePath(this.url)), async () => {
        await this.runSqliteMigrations(database, migrations);
        database.exec(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at TEXT NOT NULL
          );
          CREATE TABLE IF NOT EXISTS anchor_kit_schema_migrations (
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL
          );
        `);
        this.migrateInteractiveTransactionFieldsSqlite();
        this.upgradeLegacyWebhookDedupeSqlite();
        await this.applyWebhookAttemptMigrationSqlite();
        for (const statement of SQLITE_INDEX_STATEMENTS) {
          database.exec(statement);
        }
      });
      return;
    }

    if (this.postgres) {
      const postgres = this.postgres;
      await withPostgresMigrationLock(postgres, async () => {
        await postgres.query(`
          CREATE TABLE IF NOT EXISTS anchor_kit_migrations (
            name TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL
          )
        `);
        const result = await postgres.query<{ name: string }>(
          'SELECT name FROM anchor_kit_migrations',
        );
        const applied = new Set(result.rows.map((row) => row.name));
        const context: SchemaMigrationContext = {
          dialect: 'postgres',
          execute: async (sql) => {
            await postgres.query(sql);
          },
          hasColumn: async (table, column) => {
            const columns = await postgres.query<{ exists: boolean }>(
              `SELECT EXISTS (
                SELECT 1 FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2
              ) AS exists`,
              [table, column],
            );
            return columns.rows[0]?.exists === true;
          },
        };
        await this.applyMigrations(migrations, applied, context, {
          begin: async () => {
            await postgres.query('BEGIN');
          },
          commit: async () => {
            await postgres.query('COMMIT');
          },
          rollback: async () => {
            await postgres.query('ROLLBACK');
          },
          isApplied: async (name) => {
            const existing = await postgres.query(
              'SELECT 1 FROM anchor_kit_migrations WHERE name = $1',
              [name],
            );
            return existing.rows.length > 0;
          },
          record: async (name) => {
            await postgres.query(
              'INSERT INTO anchor_kit_migrations (name, applied_at) VALUES ($1, $2)',
              [name, nowIso()],
            );
          },
        });
        await postgres.query(`
          CREATE TABLE IF NOT EXISTS schema_migrations (
            version TEXT PRIMARY KEY,
            applied_at TIMESTAMPTZ NOT NULL
          );
        `);
        for (const column of [
          'amount_in TEXT',
          'amount_out TEXT',
          'amount_fee TEXT',
          'currency TEXT',
          'rail_reference TEXT',
          'stellar_transaction_hash TEXT',
          'stellar_signed_xdr TEXT',
        ]) {
          await postgres.query(
            `ALTER TABLE interactive_transactions ADD COLUMN IF NOT EXISTS ${column}`,
          );
        }
        await this.upgradeLegacyWebhookDedupePostgres();
        await this.applyWebhookAttemptMigrationPostgres();
        for (const statement of POSTGRES_INDEX_STATEMENTS) {
          await postgres.query(statement);
        }
      });
      return;
    }

    throw new ConfigError('Database not connected');
  }

  private async runSqliteMigrations(
    database: SqliteLike,
    migrations: readonly SchemaMigration[],
  ): Promise<void> {
    database.exec('BEGIN IMMEDIATE');
    try {
      database.exec(`
        CREATE TABLE IF NOT EXISTS anchor_kit_migrations (
          name TEXT PRIMARY KEY,
          applied_at TEXT NOT NULL
        )
      `);
      database.exec('COMMIT');
    } catch (error) {
      try {
        database.exec('ROLLBACK');
      } catch (rollbackError) {
        throw new AggregateError(
          [error, rollbackError],
          'Could not initialize the SQLite migration metadata table',
          { cause: rollbackError },
        );
      }
      throw error;
    }

    const rows = database.prepare('SELECT name FROM anchor_kit_migrations').all() as Array<{
      name: string;
    }>;
    const applied = new Set(rows.map((row) => row.name));
    const context: SchemaMigrationContext = {
      dialect: 'sqlite',
      execute: async (sql) => {
        database.exec(sql);
      },
      hasColumn: async (table, column) => {
        const escapedTable = table.replaceAll('"', '""');
        const columns = database.prepare(`PRAGMA table_info("${escapedTable}")`).all() as Array<{
          name?: unknown;
        }>;
        return columns.some((item) => item.name === column);
      },
    };
    await this.applyMigrations(migrations, applied, context, {
      begin: async () => {
        database.exec('BEGIN IMMEDIATE');
      },
      commit: async () => {
        database.exec('COMMIT');
      },
      rollback: async () => {
        database.exec('ROLLBACK');
      },
      isApplied: async (name) =>
        database.prepare('SELECT 1 FROM anchor_kit_migrations WHERE name = ?').get(name) !== null,
      record: async (name) => {
        database
          .prepare('INSERT INTO anchor_kit_migrations (name, applied_at) VALUES (?, ?)')
          .run(name, nowIso());
      },
    });
  }

  private async applyMigrations(
    migrations: readonly SchemaMigration[],
    applied: Set<string>,
    context: SchemaMigrationContext,
    transaction: {
      begin(): Promise<void>;
      commit(): Promise<void>;
      rollback(): Promise<void>;
      isApplied(name: string): Promise<boolean>;
      record(name: string): Promise<void>;
    },
  ): Promise<void> {
    for (const migration of migrations) {
      if (applied.has(migration.name)) {
        continue;
      }

      await transaction.begin();
      const started = performance.now();
      const diagnosticId = CORE_MIGRATIONS.some((core) => core.name === migration.name)
        ? migration.name
        : 'plugin';
      try {
        if (await transaction.isApplied(migration.name)) {
          applied.add(migration.name);
          await transaction.commit();
          continue;
        }

        await migration.up(context);
        await transaction.record(migration.name);
        await transaction.commit();
        applied.add(migration.name);
        reportMigration(this.migrationDiagnostics, diagnosticId, started, 'success');
      } catch (error) {
        reportMigration(this.migrationDiagnostics, diagnosticId, started, 'failure');
        try {
          await transaction.rollback();
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            `Migration "${migration.name}" failed and its transaction could not be rolled back`,
            { cause: rollbackError },
          );
        }
        throw error;
      }
    }
  }

  private async applyWebhookAttemptMigrationSqlite(): Promise<void> {
    if (!this.sqlite) {
      throw new ConfigError('Database not connected');
    }

    const applied = this.sqlite
      .prepare('SELECT version FROM schema_migrations WHERE version = ? LIMIT 1')
      .get(WEBHOOK_ATTEMPT_MIGRATION_VERSION) as { version?: unknown } | null;

    if (applied) {
      return;
    }

    const existingColumns = this.sqlite
      .prepare('PRAGMA table_info(webhook_events)')
      .all() as Array<{ name?: unknown }>;
    const existingNames = new Set(existingColumns.map((column) => String(column.name)));

    for (const statement of WEBHOOK_ATTEMPT_SQLITE_DDL) {
      const columnName = statement.split(' ADD COLUMN ')[1]?.split(' ')[0];
      if (columnName && existingNames.has(columnName)) {
        continue;
      }
      this.sqlite.exec(statement);
    }

    this.sqlite
      .prepare('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)')
      .run(WEBHOOK_ATTEMPT_MIGRATION_VERSION, nowIso());
  }

  private async applyWebhookAttemptMigrationPostgres(): Promise<void> {
    const postgres = this.requirePostgres();
    const applied = await postgres.query<{ version: string }>(
      'SELECT version FROM schema_migrations WHERE version = $1 LIMIT 1',
      [WEBHOOK_ATTEMPT_MIGRATION_VERSION],
    );

    if (applied.rows.length > 0) {
      return;
    }

    for (const statement of WEBHOOK_ATTEMPT_POSTGRES_DDL) {
      await postgres.query(statement);
    }

    await postgres.query(
      'INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2) ON CONFLICT(version) DO NOTHING',
      [WEBHOOK_ATTEMPT_MIGRATION_VERSION, nowIso()],
    );
  }

  private migrateInteractiveTransactionFieldsSqlite(): void {
    if (!this.sqlite) throw new ConfigError('Database not connected');

    const existingColumns = this.sqlite
      .prepare('PRAGMA table_info(interactive_transactions)')
      .all() as Array<{ name?: unknown }>;
    const existingNames = new Set(existingColumns.map((column) => String(column.name)));
    const columnDefinitions = [
      ['amount_in', 'TEXT'],
      ['amount_out', 'TEXT'],
      ['amount_fee', 'TEXT'],
      ['currency', 'TEXT'],
      ['rail_reference', 'TEXT'],
      ['stellar_transaction_hash', 'TEXT'],
      ['stellar_signed_xdr', 'TEXT'],
    ] as const;

    for (const [column, type] of columnDefinitions) {
      if (!existingNames.has(column)) {
        this.sqlite.exec(`ALTER TABLE interactive_transactions ADD COLUMN ${column} ${type}`);
      }
    }

    this.sqlite
      .prepare(
        'INSERT INTO anchor_kit_schema_migrations (version, applied_at) VALUES (?, ?) ON CONFLICT(version) DO NOTHING',
      )
      .run(1, nowIso());
  }

  /**
   * Rebuilds the SQLite `webhook_events` table when it still carries the
   * pre-AK-046 single-column `UNIQUE(event_id)` constraint.
   *
   * SQLite has no `ALTER TABLE ... DROP CONSTRAINT`, so the only safe upgrade is
   * a rename-based rebuild inside a single transaction. Fresh databases pick up
   * the new constraint from `CREATE TABLE ... UNIQUE(provider, event_id)` and
   * skip this branch entirely, keeping the migration statement count stable.
   */
  private upgradeLegacyWebhookDedupeSqlite(): void {
    if (!this.sqlite) return;

    const schemaRow = this.sqlite
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'webhook_events'")
      .get() as { sql?: string | null } | null;
    const schemaSql = schemaRow?.sql ?? '';

    if (WEBHOOK_COMPOSITE_UNIQUE_PATTERN.test(schemaSql)) {
      return;
    }

    const existingColumns = this.sqlite
      .prepare('PRAGMA table_info(webhook_events)')
      .all() as Array<{ name?: unknown }>;
    const existingNames = new Set(existingColumns.map((column) => String(column.name)));
    const attemptColumnDefinitions: Record<string, string> = {
      attempt_id: 'TEXT',
      attempt_number: 'INTEGER NOT NULL DEFAULT 0',
      lease_owner: 'TEXT',
      lease_expires_at: 'TEXT',
      operation_key: 'TEXT',
    };
    const preservedAttemptColumns = WEBHOOK_ATTEMPT_COLUMNS.filter((column) =>
      existingNames.has(column),
    );
    const optionalDefinitions = preservedAttemptColumns
      .map((column) => `${column} ${attemptColumnDefinitions[column]}`)
      .join(',\n        ');
    const optionalColumnList = preservedAttemptColumns.length
      ? `, ${preservedAttemptColumns.join(', ')}`
      : '';

    this.sqlite.exec(`
      BEGIN;
      CREATE TABLE webhook_events_rebuild (
        id TEXT PRIMARY KEY,
        event_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL,
        error_message TEXT,
        processed_at TEXT,
        created_at TEXT NOT NULL,
        ${optionalDefinitions ? `${optionalDefinitions},` : ''}
        UNIQUE(provider, event_id)
      );
      INSERT INTO webhook_events_rebuild
        (id, event_id, provider, payload, status, error_message, processed_at, created_at${optionalColumnList})
        SELECT id, event_id, provider, payload, status, error_message, processed_at, created_at${optionalColumnList}
        FROM webhook_events;
      DROP TABLE webhook_events;
      ALTER TABLE webhook_events_rebuild RENAME TO webhook_events;
      COMMIT;
    `);
  }

  /**
   * Upgrades PostgreSQL `webhook_events` in place:
   *  - drops any legacy single-column `UNIQUE (event_id)` constraint(s), and
   *  - adds the composite `UNIQUE (provider, event_id)` constraint if missing.
   *
   * Both steps are idempotent so the migration can run on fresh installs,
   * partially-upgraded databases, and already-migrated databases unchanged.
   */
  private async upgradeLegacyWebhookDedupePostgres(): Promise<void> {
    await this.requirePostgres().query(`
      DO $$
      DECLARE
        constraint_name text;
      BEGIN
        FOR constraint_name IN
          SELECT c.conname
          FROM pg_constraint c
          JOIN pg_class t ON c.conrelid = t.oid
          WHERE t.relname = 'webhook_events'
            AND c.contype = 'u'
            AND pg_get_constraintdef(c.oid) ~ '^UNIQUE\\s*\\(\\s*event_id\\s*\\)$'
        LOOP
          EXECUTE format('ALTER TABLE webhook_events DROP CONSTRAINT %I', constraint_name);
        END LOOP;

        IF NOT EXISTS (
          SELECT 1
          FROM pg_constraint c
          JOIN pg_class t ON c.conrelid = t.oid
          WHERE t.relname = 'webhook_events'
            AND c.contype = 'u'
            AND pg_get_constraintdef(c.oid) ~ '^UNIQUE\\s*\\(\\s*provider\\s*,\\s*event_id\\s*\\)$'
        ) THEN
          ALTER TABLE webhook_events
            ADD CONSTRAINT webhook_events_provider_event_id_key UNIQUE (provider, event_id);
        END IF;
      END $$;
    `);
  }

  public async insertAuthChallenge(input: {
    id: string;
    account: string;
    challenge: string;
    expiresAt: string;
  }): Promise<void> {
    const createdAt = nowIso();
    if (this.sqlite) {
      this.sqlite
        .prepare(
          'INSERT INTO auth_challenges (id, account, challenge, expires_at, consumed_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)',
        )
        .run(input.id, input.account, input.challenge, input.expiresAt, createdAt);
      return;
    }

    await this.requirePostgres().query(
      'INSERT INTO auth_challenges (id, account, challenge, expires_at, consumed_at, created_at) VALUES ($1, $2, $3, $4, NULL, $5)',
      [input.id, input.account, input.challenge, input.expiresAt, createdAt],
    );
  }

  public async getAuthChallengeByChallenge(challenge: string): Promise<AuthChallengeRecord | null> {
    if (this.sqlite) {
      const row = this.sqlite
        .prepare('SELECT * FROM auth_challenges WHERE challenge = ? LIMIT 1')
        .get(challenge) as Record<string, unknown> | null;

      if (!row) return null;
      return {
        id: String(row.id),
        account: String(row.account),
        challenge: String(row.challenge),
        expiresAt: String(row.expires_at),
        consumedAt: row.consumed_at ? String(row.consumed_at) : null,
        createdAt: String(row.created_at),
      };
    }

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM auth_challenges WHERE challenge = $1 LIMIT 1',
      [challenge],
    );

    const row = response.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      account: String(row.account),
      challenge: String(row.challenge),
      expiresAt: String(row.expires_at),
      consumedAt: row.consumed_at ? String(row.consumed_at) : null,
      createdAt: String(row.created_at),
    };
  }

  public async markAuthChallengeConsumed(id: string): Promise<boolean> {
    const consumedAt = nowIso();
    if (this.sqlite) {
      const result = this.sqlite
        .prepare('UPDATE auth_challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL')
        .run(consumedAt, id);
      return result.changes > 0;
    }

    const response = await this.requirePostgres().query(
      'UPDATE auth_challenges SET consumed_at = $1 WHERE id = $2 AND consumed_at IS NULL',
      [consumedAt, id],
    );
    return (response.rowCount ?? 0) > 0;
  }

  public async insertInteractiveSession(input: {
    id: string;
    account: string;
    transactionId: string;
    actions: string[];
    expiresAt: string;
  }): Promise<InteractiveSessionRecord> {
    if (
      !input.id.trim() ||
      !input.account.trim() ||
      !input.transactionId.trim() ||
      input.actions.length === 0 ||
      !input.actions.every((action) => typeof action === 'string' && action.trim().length > 0) ||
      !Number.isFinite(Date.parse(input.expiresAt))
    ) {
      throw new RangeError('Interactive session requires valid identity, actions, and expiry');
    }
    const actions = [...new Set(input.actions)];
    const createdAt = nowIso();
    if (this.sqlite) {
      this.sqlite
        .prepare(
          'INSERT INTO interactive_sessions (id, account, transaction_id, actions, consumed_actions, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, ?, ?, NULL, ?)',
        )
        .run(
          input.id,
          input.account,
          input.transactionId,
          JSON.stringify(actions),
          '[]',
          input.expiresAt,
          createdAt,
        );
    } else {
      await this.requirePostgres().query(
        "INSERT INTO interactive_sessions (id, account, transaction_id, actions, consumed_actions, expires_at, revoked_at, created_at) VALUES ($1, $2, $3, $4::jsonb, '[]'::jsonb, $5, NULL, $6)",
        [
          input.id,
          input.account,
          input.transactionId,
          JSON.stringify(actions),
          input.expiresAt,
          createdAt,
        ],
      );
    }
    return {
      id: input.id,
      account: input.account,
      transactionId: input.transactionId,
      actions,
      consumedActions: [],
      expiresAt: input.expiresAt,
      revokedAt: null,
      createdAt,
    };
  }

  public async getInteractiveSessionById(id: string): Promise<InteractiveSessionRecord | null> {
    if (this.sqlite) {
      const row = this.sqlite
        .prepare('SELECT * FROM interactive_sessions WHERE id = ? LIMIT 1')
        .get(id) as Record<string, unknown> | null;
      return row ? this.mapInteractiveSessionRow(row) : null;
    }
    const response = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM interactive_sessions WHERE id = $1 LIMIT 1',
      [id],
    );
    const row = response.rows[0];
    return row ? this.mapInteractiveSessionRow(row) : null;
  }

  public async revokeInteractiveSession(id: string): Promise<boolean> {
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          'UPDATE interactive_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL',
        )
        .run(nowIso(), id);
      return result.changes > 0;
    }
    const response = await this.requirePostgres().query<{ id: string }>(
      'UPDATE interactive_sessions SET revoked_at = clock_timestamp() WHERE id = $1 AND revoked_at IS NULL RETURNING id',
      [id],
    );
    return response.rows.length > 0;
  }

  public async consumeInteractiveSessionAction(id: string, action: string): Promise<boolean> {
    if (!action.trim()) return false;
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          `UPDATE interactive_sessions
           SET consumed_actions = json_insert(consumed_actions, '$[#]', json(?))
           WHERE id = ? AND revoked_at IS NULL
             AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
             AND EXISTS (SELECT 1 FROM json_each(actions) WHERE value = ?)
             AND NOT EXISTS (SELECT 1 FROM json_each(consumed_actions) WHERE value = ?)`,
        )
        .run(JSON.stringify(action), id, action, action);
      return result.changes > 0;
    }
    const response = await this.requirePostgres().query<{ id: string }>(
      `UPDATE interactive_sessions
       SET consumed_actions = consumed_actions || jsonb_build_array($2::text)
       WHERE id = $1 AND revoked_at IS NULL AND expires_at > clock_timestamp()
         AND actions @> jsonb_build_array($2::text)
         AND NOT consumed_actions @> jsonb_build_array($2::text)
       RETURNING id`,
      [id, action],
    );
    return response.rows.length > 0;
  }

  public async insertInteractiveTransaction(input: {
    id: string;
    account: string;
    kind: 'deposit';
    assetCode: string;
    amount: string;
    amountIn?: string | null;
    amountOut?: string | null;
    amountFee?: string | null;
    currency?: string | null;
    railReference?: string | null;
    stellarTransactionHash?: string | null;
    stellarSignedXdr?: string | null;
    status: TransactionStatus;
  }): Promise<InteractiveTransactionRecord> {
    const createdAt = nowIso();
    const updatedAt = createdAt;

    if (this.sqlite) {
      this.sqlite
        .prepare(
          'INSERT INTO interactive_transactions (id, account, kind, asset_code, amount, amount_in, amount_out, amount_fee, currency, rail_reference, stellar_transaction_hash, stellar_signed_xdr, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          input.id,
          input.account,
          input.kind,
          input.assetCode,
          input.amount,
          input.amountIn ?? null,
          input.amountOut ?? null,
          input.amountFee ?? null,
          input.currency ?? null,
          input.railReference ?? null,
          input.stellarTransactionHash ?? null,
          input.stellarSignedXdr ?? null,
          input.status,
          createdAt,
          updatedAt,
        );
    } else {
      await this.requirePostgres().query(
        'INSERT INTO interactive_transactions (id, account, kind, asset_code, amount, amount_in, amount_out, amount_fee, currency, rail_reference, stellar_transaction_hash, stellar_signed_xdr, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)',
        [
          input.id,
          input.account,
          input.kind,
          input.assetCode,
          input.amount,
          input.amountIn ?? null,
          input.amountOut ?? null,
          input.amountFee ?? null,
          input.currency ?? null,
          input.railReference ?? null,
          input.stellarTransactionHash ?? null,
          input.stellarSignedXdr ?? null,
          input.status,
          createdAt,
          updatedAt,
        ],
      );
    }

    return {
      id: input.id,
      account: input.account,
      kind: input.kind,
      assetCode: input.assetCode,
      amount: input.amount,
      amountIn: input.amountIn ?? null,
      amountOut: input.amountOut ?? null,
      amountFee: input.amountFee ?? null,
      currency: input.currency ?? null,
      railReference: input.railReference ?? null,
      stellarTransactionHash: input.stellarTransactionHash ?? null,
      stellarSignedXdr: input.stellarSignedXdr ?? null,
      status: input.status,
      createdAt,
      updatedAt,
    };
  }

  public async getInteractiveTransactionById(
    id: string,
  ): Promise<InteractiveTransactionRecord | null> {
    if (this.sqlite) {
      const row = this.sqlite
        .prepare('SELECT * FROM interactive_transactions WHERE id = ? LIMIT 1')
        .get(id) as Record<string, unknown> | null;

      if (!row) return null;
      return this.mapTransactionRow(row);
    }

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM interactive_transactions WHERE id = $1 LIMIT 1',
      [id],
    );

    const row = response.rows[0];
    if (!row) return null;
    return this.mapTransactionRow(row);
  }

  public async setInteractiveTransactionRailPayment(input: {
    transactionId: string;
    railReference: string;
    amountIn: string;
    currency: string;
  }): Promise<boolean> {
    const updatedAt = nowIso();
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          `UPDATE interactive_transactions
           SET rail_reference = ?, amount_in = ?, currency = ?, updated_at = ?
           WHERE id = ? AND kind = 'deposit' AND status = 'incomplete'
             AND (rail_reference IS NULL OR (rail_reference = ? AND amount_in = ? AND currency = ?))`,
        )
        .run(
          input.railReference,
          input.amountIn,
          input.currency,
          updatedAt,
          input.transactionId,
          input.railReference,
          input.amountIn,
          input.currency,
        );
      return result.changes === 1;
    }
    const result = await this.requirePostgres().query<{ id: string }>(
      `UPDATE interactive_transactions
       SET rail_reference = $1, amount_in = $2, currency = $3, updated_at = $4
       WHERE id = $5 AND kind = 'deposit' AND status = 'incomplete'
         AND (rail_reference IS NULL OR (rail_reference = $1 AND amount_in = $2 AND currency = $3))
       RETURNING id`,
      [input.railReference, input.amountIn, input.currency, updatedAt, input.transactionId],
    );
    return result.rows.length === 1;
  }

  public async setInteractiveTransactionRailCheckout(input: {
    transactionId: string;
    railReference: string;
    checkoutUrl: string;
    providerReference?: string;
  }): Promise<boolean> {
    const url = new URL(input.checkoutUrl);
    if (url.protocol !== 'https:' || url.username || url.password) {
      throw new ConfigError('A secure checkout URL is required');
    }
    const values = [
      input.checkoutUrl,
      input.providerReference ?? null,
      nowIso(),
      input.transactionId,
      input.railReference,
    ];
    if (this.sqlite) {
      return (
        this.sqlite
          .prepare(
            `UPDATE interactive_transactions
        SET rail_checkout_url = ?, rail_provider_reference = ?, updated_at = ?
        WHERE id = ? AND rail_reference = ? AND status = 'incomplete' AND kind = 'deposit'
          AND (rail_checkout_url IS NULL OR rail_checkout_url = ?)`,
          )
          .run(...values, input.checkoutUrl).changes === 1
      );
    }
    const result = await this.requirePostgres().query(
      `UPDATE interactive_transactions
      SET rail_checkout_url = $1, rail_provider_reference = $2, updated_at = $3
      WHERE id = $4 AND rail_reference = $5 AND status = 'incomplete' AND kind = 'deposit'
        AND (rail_checkout_url IS NULL OR rail_checkout_url = $1)`,
      values,
    );
    return result.rowCount === 1;
  }

  public async persistSignedStellarTransaction(input: {
    transactionId: string;
    signedXdr: string;
    transactionHash: string;
  }): Promise<boolean> {
    if (!input.signedXdr.trim() || !/^[a-fA-F0-9]{64}$/.test(input.transactionHash)) {
      throw new ConfigError('A signed XDR and 64-character Stellar transaction hash are required');
    }
    const hash = input.transactionHash.toLowerCase();
    const updatedAt = nowIso();
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          `UPDATE interactive_transactions
           SET stellar_signed_xdr = ?, stellar_transaction_hash = ?, updated_at = ?
           WHERE id = ? AND status = 'pending_stellar'
             AND (stellar_signed_xdr IS NULL OR (stellar_signed_xdr = ? AND LOWER(stellar_transaction_hash) = ?))
             AND (stellar_transaction_hash IS NULL OR LOWER(stellar_transaction_hash) = ?)`,
        )
        .run(input.signedXdr, hash, updatedAt, input.transactionId, input.signedXdr, hash, hash);
      return result.changes === 1;
    }
    const result = await this.requirePostgres().query<{ id: string }>(
      `UPDATE interactive_transactions
       SET stellar_signed_xdr = $1, stellar_transaction_hash = $2, updated_at = $3
       WHERE id = $4 AND status = 'pending_stellar'
         AND (stellar_signed_xdr IS NULL OR (stellar_signed_xdr = $1 AND LOWER(stellar_transaction_hash) = $2))
         AND (stellar_transaction_hash IS NULL OR LOWER(stellar_transaction_hash) = $2)
       RETURNING id`,
      [input.signedXdr, hash, updatedAt, input.transactionId],
    );
    return result.rows.length === 1;
  }

  public async findInteractiveTransaction(input: {
    account: string;
    identifier: InteractiveTransactionIdentifier;
  }): Promise<InteractiveTransactionRecord | null> {
    const column =
      input.identifier.kind === 'id'
        ? 'id'
        : input.identifier.kind === 'stellar_transaction_id'
          ? 'stellar_transaction_hash'
          : 'rail_reference';
    if (this.sqlite) {
      const rows = this.sqlite
        .prepare(
          `SELECT * FROM interactive_transactions WHERE account = ? AND ${column} = ? LIMIT 2`,
        )
        .all(input.account, input.identifier.value) as Record<string, unknown>[];
      return rows.length === 1 ? this.mapTransactionRow(rows[0]) : null;
    }
    const result = await this.requirePostgres().query<Record<string, unknown>>(
      `SELECT * FROM interactive_transactions WHERE account = $1 AND ${column} = $2 LIMIT 2`,
      [input.account, input.identifier.value],
    );
    return result.rows.length === 1 ? this.mapTransactionRow(result.rows[0]) : null;
  }

  public async listTransactions(
    input: TransactionHistoryQuery,
  ): Promise<InteractiveTransactionRecord[]> {
    validateTransactionHistory(input);
    const values: Array<string | number> = [input.account, input.assetCode];
    const bind = (value: string | number) => {
      values.push(value);
      return this.sqlite ? '?' : `$${values.length}`;
    };
    const where = [
      this.sqlite ? 'account = ?' : 'account = $1',
      this.sqlite ? 'asset_code = ?' : 'asset_code = $2',
    ];
    if (input.kind !== undefined) where.push(`kind = ${bind(input.kind)}`);
    if (input.noOlderThan !== undefined)
      where.push(`created_at >= ${bind(new Date(input.noOlderThan).toISOString())}`);
    if (input.pagingId !== undefined) {
      const cursor = await this.findInteractiveTransaction({
        account: input.account,
        identifier: { kind: 'id', value: input.pagingId },
      });
      if (
        !cursor ||
        cursor.assetCode !== input.assetCode ||
        (input.kind !== undefined && cursor.kind !== input.kind)
      ) {
        throw new ValidationError('Invalid transaction history cursor');
      }
      where.push(
        `(created_at < ${bind(cursor.createdAt)} OR (created_at = ${bind(cursor.createdAt)} AND id < ${bind(cursor.id)}))`,
      );
    }
    const sql = `SELECT * FROM interactive_transactions WHERE ${where.join(' AND ')} ORDER BY created_at DESC, id DESC LIMIT ${bind(input.limit ?? 10)}`;
    const rows = this.sqlite
      ? (this.sqlite.prepare(sql).all(...values) as Record<string, unknown>[])
      : (await this.requirePostgres().query<Record<string, unknown>>(sql, values)).rows;
    return rows.map((row) => this.mapTransactionRow(row));
  }

  public async listPendingTransactionsBefore(
    cutoffIso: string,
  ): Promise<InteractiveTransactionRecord[]> {
    if (this.sqlite) {
      const rows = this.sqlite
        .prepare(
          "SELECT * FROM interactive_transactions WHERE status = 'pending_user_transfer_start' AND created_at < ? ORDER BY created_at ASC, id ASC",
        )
        .all(cutoffIso) as Record<string, unknown>[];
      return rows.map((row) => this.mapTransactionRow(row));
    }

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      "SELECT * FROM interactive_transactions WHERE status = 'pending_user_transfer_start' AND created_at < $1 ORDER BY created_at ASC, id ASC",
      [cutoffIso],
    );
    return response.rows.map((row) => this.mapTransactionRow(row));
  }

  public async updateTransactionStatus(
    id: string,
    status: TransactionStatus,
    expectedStatus?: TransactionStatus,
  ): Promise<boolean> {
    const updatedAt = nowIso();
    if (this.sqlite) {
      const result = expectedStatus
        ? this.sqlite
            .prepare(
              'UPDATE interactive_transactions SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
            )
            .run(status, updatedAt, id, expectedStatus)
        : this.sqlite
            .prepare('UPDATE interactive_transactions SET status = ?, updated_at = ? WHERE id = ?')
            .run(status, updatedAt, id);
      return result.changes > 0;
    }

    const response = expectedStatus
      ? await this.requirePostgres().query<{ id: string }>(
          'UPDATE interactive_transactions SET status = $1, updated_at = $2 WHERE id = $3 AND status = $4 RETURNING id',
          [status, updatedAt, id, expectedStatus],
        )
      : await this.requirePostgres().query<{ id: string }>(
          'UPDATE interactive_transactions SET status = $1, updated_at = $2 WHERE id = $3 RETURNING id',
          [status, updatedAt, id],
        );
    return response.rows.length > 0;
  }

  public async listUndeliveredTransactionTransitions(
    pluginId: string,
    limit: number,
  ): Promise<TransactionTransitionAudit[]> {
    if (!pluginId.trim() || !Number.isSafeInteger(limit) || limit < 1 || limit > 1000) {
      throw new RangeError('Invalid transition delivery query');
    }
    const sql = `SELECT a.* FROM transaction_transition_audit a
      JOIN interactive_transactions t ON t.id = a.transaction_id
      WHERE NOT EXISTS (SELECT 1 FROM transaction_transition_deliveries d
        WHERE d.event_id = a.event_id AND d.plugin_id = ${this.sqlite ? '?' : '$1'})
      ORDER BY a.occurred_at, a.event_id LIMIT ${this.sqlite ? '?' : '$2'}`;
    const rows = this.sqlite
      ? (this.sqlite.prepare(sql).all(pluginId, limit) as Record<string, unknown>[])
      : (await this.requirePostgres().query<Record<string, unknown>>(sql, [pluginId, limit])).rows;
    return rows.map((row) => {
      if (!isTransactionStatus(row.old_status) || !isTransactionStatus(row.new_status)) {
        throw new ConfigError('Invalid transaction transition audit status');
      }
      return {
        eventId: String(row.event_id),
        transactionId: String(row.transaction_id),
        operationId: String(row.operation_id),
        oldStatus: row.old_status,
        newStatus: row.new_status,
        reason: String(row.reason),
        occurredAt: String(row.occurred_at),
      };
    });
  }

  public async markTransactionTransitionDelivered(
    eventId: string,
    pluginId: string,
  ): Promise<void> {
    const values = [eventId, pluginId, nowIso()];
    const sql = `INSERT INTO transaction_transition_deliveries (event_id, plugin_id, delivered_at)
      VALUES (${this.sqlite ? '?, ?, ?' : '$1, $2, $3'}) ON CONFLICT(event_id, plugin_id) DO NOTHING`;
    if (this.sqlite) this.sqlite.prepare(sql).run(...values);
    else await this.requirePostgres().query(sql, values);
  }

  public async transitionInteractiveTransaction(input: {
    id: string;
    expectedStatus: TransactionStatus;
    status: TransactionStatus;
    amount?: string;
  }): Promise<TransactionTransitionResult> {
    if (!getAllowedNextTransactionStatuses(input.expectedStatus).includes(input.status)) {
      const transaction = await this.getInteractiveTransactionById(input.id);
      return {
        outcome: 'conflict',
        reason: transaction ? 'invalid_transition' : 'not_found',
        transaction,
      };
    }

    const updatedAt = nowIso();
    let updated = false;

    if (this.sqlite) {
      const result =
        input.amount === undefined
          ? this.sqlite
              .prepare(
                'UPDATE interactive_transactions SET status = ?, updated_at = ? WHERE id = ? AND status = ?',
              )
              .run(input.status, updatedAt, input.id, input.expectedStatus)
          : this.sqlite
              .prepare(
                'UPDATE interactive_transactions SET status = ?, amount = ?, updated_at = ? WHERE id = ? AND status = ?',
              )
              .run(input.status, input.amount, updatedAt, input.id, input.expectedStatus);
      updated = result.changes > 0;
    } else {
      const response =
        input.amount === undefined
          ? await this.requirePostgres().query<Record<string, unknown>>(
              'UPDATE interactive_transactions SET status = $1, updated_at = $2 WHERE id = $3 AND status = $4 RETURNING *',
              [input.status, updatedAt, input.id, input.expectedStatus],
            )
          : await this.requirePostgres().query<Record<string, unknown>>(
              'UPDATE interactive_transactions SET status = $1, amount = $2, updated_at = $3 WHERE id = $4 AND status = $5 RETURNING *',
              [input.status, input.amount, updatedAt, input.id, input.expectedStatus],
            );

      const row = response.rows[0];
      if (row) {
        return { outcome: 'updated', transaction: this.mapTransactionRow(row) };
      }
    }

    if (updated) {
      const transaction = await this.getInteractiveTransactionById(input.id);
      if (!transaction) {
        throw new ConfigError('Transaction disappeared after a successful status transition');
      }
      return { outcome: 'updated', transaction };
    }

    const transaction = await this.getInteractiveTransactionById(input.id);
    return {
      outcome: 'conflict',
      reason: transaction ? 'status_mismatch' : 'not_found',
      transaction,
    };
  }

  public async confirmSettlement(input: {
    transactionId: string;
    transactionHash: string;
    amount: string;
    recipient: string;
  }): Promise<ConfirmSettlementResult> {
    if (!input.transactionId.trim() || !input.recipient.trim()) {
      throw new ConfigError(
        'Settlement confirmation transaction ID and recipient must not be empty',
      );
    }
    if (!/^[0-9a-f]{64}$/i.test(input.transactionHash)) {
      throw new ConfigError(
        'Settlement confirmation requires a 64-character Stellar transaction hash',
      );
    }

    const transactionHash = input.transactionHash.toLowerCase();
    const matchesConfirmation = (transaction: InteractiveTransactionRecord): boolean => {
      let amountMatches: boolean;
      try {
        amountMatches =
          new Big(input.amount).gt(0) &&
          new Big(input.amount).eq(transaction.amountOut ?? transaction.amount);
      } catch {
        amountMatches = false;
      }
      return amountMatches && transaction.account === input.recipient;
    };

    if (this.sqlite) {
      const database = this.sqlite;
      const confirm = database.transaction((): ConfirmSettlementResult => {
        const row = database
          .prepare('SELECT * FROM interactive_transactions WHERE id = ? LIMIT 1')
          .get(input.transactionId) as Record<string, unknown> | null;
        if (!row) return { outcome: 'conflict', reason: 'not_found', transaction: null };

        const transaction = this.mapTransactionRow(row);
        if (!matchesConfirmation(transaction)) {
          return { outcome: 'conflict', reason: 'confirmation_mismatch', transaction };
        }
        if (
          transaction.stellarTransactionHash &&
          transaction.stellarTransactionHash.toLowerCase() !== transactionHash
        ) {
          return { outcome: 'conflict', reason: 'hash_mismatch', transaction };
        }
        if (transaction.status === 'completed') {
          if (!transaction.stellarTransactionHash) {
            return { outcome: 'conflict', reason: 'hash_mismatch', transaction };
          }
          return { outcome: 'replayed', transaction };
        }
        if (transaction.status !== 'pending_stellar') {
          return { outcome: 'conflict', reason: 'status_mismatch', transaction };
        }

        const update = database
          .prepare(
            "UPDATE interactive_transactions SET status = 'completed', stellar_transaction_hash = ?, updated_at = ? WHERE id = ? AND status = 'pending_stellar' AND (stellar_transaction_hash IS NULL OR LOWER(stellar_transaction_hash) = ?)",
          )
          .run(transactionHash, nowIso(), input.transactionId, transactionHash);
        if (update.changes !== 1) {
          const currentRow = database
            .prepare('SELECT * FROM interactive_transactions WHERE id = ? LIMIT 1')
            .get(input.transactionId) as Record<string, unknown> | null;
          const current = currentRow ? this.mapTransactionRow(currentRow) : null;
          return {
            outcome: 'conflict',
            reason: current ? 'status_mismatch' : 'not_found',
            transaction: current,
          };
        }

        const completedRow = database
          .prepare('SELECT * FROM interactive_transactions WHERE id = ? LIMIT 1')
          .get(input.transactionId) as Record<string, unknown> | null;
        if (!completedRow) throw new ConfigError('Confirmed transaction disappeared after update');
        return { outcome: 'completed', transaction: this.mapTransactionRow(completedRow) };
      });
      return confirm.immediate();
    }

    const Client = this.postgresClientConstructor;
    if (!Client) throw new ConfigError('PostgreSQL client is not connected');

    const postgres = new Client({ connectionString: this.url });
    return (async (): Promise<ConfirmSettlementResult> => {
      let transactionStarted = false;
      let operationError: unknown;
      try {
        await postgres.connect();
        await postgres.query(`SET search_path TO "${this.schema ?? 'public'}"`);
        await postgres.query('BEGIN');
        transactionStarted = true;

        const response = await postgres.query<Record<string, unknown>>(
          'SELECT * FROM interactive_transactions WHERE id = $1 LIMIT 1 FOR UPDATE',
          [input.transactionId],
        );
        const row = response.rows[0];
        if (!row) {
          await postgres.query('COMMIT');
          transactionStarted = false;
          return { outcome: 'conflict', reason: 'not_found', transaction: null };
        }

        const transaction = this.mapTransactionRow(row);
        if (!matchesConfirmation(transaction)) {
          await postgres.query('COMMIT');
          transactionStarted = false;
          return { outcome: 'conflict', reason: 'confirmation_mismatch', transaction };
        }
        if (
          transaction.stellarTransactionHash &&
          transaction.stellarTransactionHash.toLowerCase() !== transactionHash
        ) {
          await postgres.query('COMMIT');
          transactionStarted = false;
          return { outcome: 'conflict', reason: 'hash_mismatch', transaction };
        }
        if (transaction.status === 'completed') {
          await postgres.query('COMMIT');
          transactionStarted = false;
          if (!transaction.stellarTransactionHash) {
            return { outcome: 'conflict', reason: 'hash_mismatch', transaction };
          }
          return { outcome: 'replayed', transaction };
        }
        if (transaction.status !== 'pending_stellar') {
          await postgres.query('COMMIT');
          transactionStarted = false;
          return { outcome: 'conflict', reason: 'status_mismatch', transaction };
        }

        const updated = await postgres.query<Record<string, unknown>>(
          "UPDATE interactive_transactions SET status = 'completed', stellar_transaction_hash = $1, updated_at = $2 WHERE id = $3 AND status = 'pending_stellar' AND (stellar_transaction_hash IS NULL OR LOWER(stellar_transaction_hash) = $1) RETURNING *",
          [transactionHash, nowIso(), input.transactionId],
        );
        const completedRow = updated.rows[0];
        if (!completedRow) {
          const currentResponse = await postgres.query<Record<string, unknown>>(
            'SELECT * FROM interactive_transactions WHERE id = $1 LIMIT 1',
            [input.transactionId],
          );
          await postgres.query('COMMIT');
          transactionStarted = false;
          const currentRow = currentResponse.rows[0];
          return {
            outcome: 'conflict',
            reason: currentRow ? 'status_mismatch' : 'not_found',
            transaction: currentRow ? this.mapTransactionRow(currentRow) : null,
          };
        }

        await postgres.query('COMMIT');
        transactionStarted = false;
        return { outcome: 'completed', transaction: this.mapTransactionRow(completedRow) };
      } catch (error) {
        operationError = error;
        if (transactionStarted) {
          try {
            await postgres.query('ROLLBACK');
          } catch (rollbackError) {
            operationError = new AggregateError(
              [error, rollbackError],
              'Settlement confirmation rollback failed',
              { cause: error },
            );
          }
        }
      }
      throw operationError;
    })().finally(async () => {
      await postgres.end();
    });
  }

  public async insertOrGetCustomer(input: Omit<Customer, 'created_at'>): Promise<Customer> {
    const createdAt = Date.now();
    const kycData = input.kyc_data ? JSON.stringify(input.kyc_data) : null;

    if (this.sqlite) {
      const database = this.sqlite;
      return database.transaction(() => {
        database
          .prepare(
            'INSERT INTO customers (id, email_address, phone_number, kyc_data, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING',
          )
          .run(
            input.id,
            input.email_address ?? null,
            input.phone_number ?? null,
            kycData,
            createdAt,
          );
        database
          .prepare(
            'INSERT INTO customer_accounts (account_id, customer_id, created_at) VALUES (?, ?, ?) ON CONFLICT(account_id) DO NOTHING',
          )
          .run(input.account_id, input.id, createdAt);

        const row = database
          .prepare(
            'SELECT customers.id, customer_accounts.account_id, customers.email_address, customers.phone_number, customers.kyc_data, customers.created_at FROM customer_accounts INNER JOIN customers ON customers.id = customer_accounts.customer_id WHERE customer_accounts.account_id = ? LIMIT 1',
          )
          .get(input.account_id) as Record<string, unknown> | null;

        if (!row || String(row.id) !== input.id) {
          throw new ConfigError('Account is already associated with a different customer');
        }
        return this.mapCustomerRow(row);
      })();
    }

    const postgres = this.requirePostgres();
    await postgres.query('BEGIN');
    try {
      await postgres.query(
        'INSERT INTO customers (id, email_address, phone_number, kyc_data, created_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT(id) DO NOTHING',
        [input.id, input.email_address ?? null, input.phone_number ?? null, kycData, createdAt],
      );
      await postgres.query(
        'INSERT INTO customer_accounts (account_id, customer_id, created_at) VALUES ($1, $2, $3) ON CONFLICT(account_id) DO NOTHING',
        [input.account_id, input.id, createdAt],
      );

      const response = await postgres.query<Record<string, unknown>>(
        'SELECT customers.id, customer_accounts.account_id, customers.email_address, customers.phone_number, customers.kyc_data, customers.created_at FROM customer_accounts INNER JOIN customers ON customers.id = customer_accounts.customer_id WHERE customer_accounts.account_id = $1 LIMIT 1',
        [input.account_id],
      );
      const row = response.rows[0];

      if (!row || String(row.id) !== input.id) {
        throw new ConfigError('Account is already associated with a different customer');
      }

      await postgres.query('COMMIT');
      return this.mapCustomerRow(row);
    } catch (error) {
      let rollbackError: unknown;
      let rollbackFailed = false;
      try {
        await postgres.query('ROLLBACK');
      } catch (error) {
        rollbackFailed = true;
        rollbackError = error;
      }
      if (rollbackFailed) {
        throw new AggregateError(
          [rollbackError],
          'Customer creation failed and its database transaction could not be rolled back',
          { cause: error },
        );
      }
      throw new Error(error instanceof Error ? error.message : 'Customer creation failed', {
        cause: error,
      });
    }
  }

  public async getCustomerByAccountId(accountId: string): Promise<Customer | null> {
    const sql =
      'SELECT customers.id, customer_accounts.account_id, customers.email_address, customers.phone_number, customers.kyc_data, customers.created_at FROM customer_accounts INNER JOIN customers ON customers.id = customer_accounts.customer_id WHERE customer_accounts.account_id = ? LIMIT 1';

    if (this.sqlite) {
      const row = this.sqlite.prepare(sql).get(accountId) as Record<string, unknown> | null;
      return row ? this.mapCustomerRow(row) : null;
    }

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      sql.replace('?', '$1'),
      [accountId],
    );
    const row = response.rows[0];
    return row ? this.mapCustomerRow(row) : null;
  }

  public async updateCustomer(input: {
    id: string;
    account_id: string;
    email_address?: string;
    phone_number?: string;
    kyc_data: Customer['kyc_data'];
  }): Promise<boolean> {
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          'UPDATE customers SET email_address = COALESCE(?, email_address), phone_number = COALESCE(?, phone_number), kyc_data = ? WHERE id = ? AND EXISTS (SELECT 1 FROM customer_accounts WHERE customer_id = customers.id AND account_id = ?)',
        )
        .run(
          input.email_address ?? null,
          input.phone_number ?? null,
          JSON.stringify(input.kyc_data),
          input.id,
          input.account_id,
        );
      return result.changes === 1;
    }

    const response = await this.requirePostgres().query(
      'UPDATE customers SET email_address = COALESCE($1, email_address), phone_number = COALESCE($2, phone_number), kyc_data = $3 WHERE id = $4 AND EXISTS (SELECT 1 FROM customer_accounts WHERE customer_id = customers.id AND account_id = $5) RETURNING id',
      [
        input.email_address ?? null,
        input.phone_number ?? null,
        input.kyc_data,
        input.id,
        input.account_id,
      ],
    );
    return response.rowCount === 1;
  }

  public async getIdempotencyRecord(
    scope: string,
    idempotencyKey: string,
  ): Promise<IdempotencyRecord | null> {
    if (this.sqlite) {
      const row = this.sqlite
        .prepare('SELECT * FROM idempotency_keys WHERE scope = ? AND idempotency_key = ? LIMIT 1')
        .get(scope, idempotencyKey) as Record<string, unknown> | null;
      return row ? this.mapIdempotencyRow(row) : null;
    }

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM idempotency_keys WHERE scope = $1 AND idempotency_key = $2 LIMIT 1',
      [scope, idempotencyKey],
    );

    const row = response.rows[0];
    return row ? this.mapIdempotencyRow(row) : null;
  }

  public async insertOrGetIdempotencyRecord(input: {
    id: string;
    scope: string;
    idempotencyKey: string;
    requestHash: string;
    statusCode: number;
    responseBody: string;
  }): Promise<IdempotencyRecord> {
    const createdAt = nowIso();

    if (this.sqlite) {
      this.sqlite
        .prepare(
          'INSERT INTO idempotency_keys (id, scope, idempotency_key, request_hash, status_code, response_body, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(scope, idempotency_key) DO NOTHING',
        )
        .run(
          input.id,
          input.scope,
          input.idempotencyKey,
          input.requestHash,
          input.statusCode,
          input.responseBody,
          createdAt,
        );

      const row = this.sqlite
        .prepare('SELECT * FROM idempotency_keys WHERE scope = ? AND idempotency_key = ? LIMIT 1')
        .get(input.scope, input.idempotencyKey) as Record<string, unknown>;

      if (!row) {
        throw new ConfigError('Failed to insert or retrieve idempotency record');
      }

      return this.mapIdempotencyRow(row);
    }

    await this.requirePostgres().query(
      'INSERT INTO idempotency_keys (id, scope, idempotency_key, request_hash, status_code, response_body, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT(scope, idempotency_key) DO NOTHING',
      [
        input.id,
        input.scope,
        input.idempotencyKey,
        input.requestHash,
        input.statusCode,
        input.responseBody,
        createdAt,
      ],
    );

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM idempotency_keys WHERE scope = $1 AND idempotency_key = $2 LIMIT 1',
      [input.scope, input.idempotencyKey],
    );

    const row = response.rows[0];
    if (!row) {
      throw new ConfigError('Failed to insert or retrieve idempotency record');
    }

    return this.mapIdempotencyRow(row);
  }

  public async updateIdempotencyRecord(input: {
    scope: string;
    idempotencyKey: string;
    statusCode: number;
    responseBody: string;
  }): Promise<void> {
    if (this.sqlite) {
      this.sqlite
        .prepare(
          "UPDATE idempotency_keys SET status = 'completed', status_code = ?, response_body = ? WHERE scope = ? AND idempotency_key = ?",
        )
        .run(input.statusCode, input.responseBody, input.scope, input.idempotencyKey);
      return;
    }

    await this.requirePostgres().query(
      "UPDATE idempotency_keys SET status = 'completed', status_code = $1, response_body = $2 WHERE scope = $3 AND idempotency_key = $4",
      [input.statusCode, input.responseBody, input.scope, input.idempotencyKey],
    );
  }

  public async reserveIdempotencyRecord(input: {
    id: string;
    scope: string;
    idempotencyKey: string;
    requestHash: string;
  }): Promise<{ record: IdempotencyRecord; inserted: boolean }> {
    const createdAt = nowIso();

    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          "INSERT INTO idempotency_keys (id, scope, idempotency_key, request_hash, status, status_code, response_body, created_at) VALUES (?, ?, ?, ?, 'pending', 0, '', ?) ON CONFLICT(scope, idempotency_key) DO NOTHING",
        )
        .run(input.id, input.scope, input.idempotencyKey, input.requestHash, createdAt);
      const row = this.sqlite
        .prepare('SELECT * FROM idempotency_keys WHERE scope = ? AND idempotency_key = ? LIMIT 1')
        .get(input.scope, input.idempotencyKey) as Record<string, unknown> | null;
      if (!row) throw new ConfigError('Failed to reserve or retrieve idempotency record');
      return { record: this.mapIdempotencyRow(row), inserted: result.changes > 0 };
    }

    const postgres = this.requirePostgres();
    const result = await postgres.query(
      "INSERT INTO idempotency_keys (id, scope, idempotency_key, request_hash, status, status_code, response_body, created_at) VALUES ($1, $2, $3, $4, 'pending', 0, '', $5) ON CONFLICT(scope, idempotency_key) DO NOTHING",
      [input.id, input.scope, input.idempotencyKey, input.requestHash, createdAt],
    );
    const selected = await postgres.query<Record<string, unknown>>(
      'SELECT * FROM idempotency_keys WHERE scope = $1 AND idempotency_key = $2 LIMIT 1',
      [input.scope, input.idempotencyKey],
    );
    const row = selected.rows[0];
    if (!row) throw new ConfigError('Failed to reserve or retrieve idempotency record');
    return { record: this.mapIdempotencyRow(row), inserted: result.rowCount === 1 };
  }

  public async createDepositWithIdempotency(input: {
    transaction: {
      id: string;
      account: string;
      kind: 'deposit';
      assetCode: string;
      amount: string;
      status: TransactionStatus;
      createdAt: string;
    };
    idempotency: {
      scope: string;
      idempotencyKey: string;
      requestHash: string;
      statusCode: number;
      responseBody: string;
    };
    interactiveSession?: Pick<
      InteractiveSessionRecord,
      'id' | 'account' | 'transactionId' | 'actions' | 'expiresAt'
    >;
  }): Promise<InteractiveTransactionRecord> {
    const transaction = input.transaction;
    const updatedAt = nowIso();

    if (this.sqlite) {
      const sqlite = this.sqlite;
      const create = sqlite.transaction(() => {
        sqlite
          .prepare(
            'INSERT INTO interactive_transactions (id, account, kind, asset_code, amount, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            transaction.id,
            transaction.account,
            transaction.kind,
            transaction.assetCode,
            transaction.amount,
            transaction.status,
            transaction.createdAt,
            updatedAt,
          );
        if (input.interactiveSession) {
          const session = input.interactiveSession;
          sqlite
            .prepare(
              "INSERT INTO interactive_sessions (id, account, transaction_id, actions, consumed_actions, expires_at, revoked_at, created_at) VALUES (?, ?, ?, ?, '[]', ?, NULL, ?)",
            )
            .run(
              session.id,
              session.account,
              session.transactionId,
              JSON.stringify([...new Set(session.actions)]),
              session.expiresAt,
              nowIso(),
            );
        }
        const completed = sqlite
          .prepare(
            "UPDATE idempotency_keys SET status = 'completed', status_code = ?, response_body = ? WHERE scope = ? AND idempotency_key = ? AND request_hash = ? AND status = 'pending'",
          )
          .run(
            input.idempotency.statusCode,
            input.idempotency.responseBody,
            input.idempotency.scope,
            input.idempotency.idempotencyKey,
            input.idempotency.requestHash,
          );
        if (completed.changes !== 1) {
          throw new ConfigError('Pending idempotency reservation was not found');
        }
      });
      create();
    } else {
      const Client = this.postgresClientConstructor;
      if (!Client) {
        throw new ConfigError('PostgreSQL client is not connected');
      }

      const postgres = new Client({ connectionString: this.url });
      let transactionStarted = false;
      let operationError: unknown;
      try {
        await postgres.connect();
        await postgres.query(`SET search_path TO "${this.schema ?? 'public'}"`);
        await postgres.query('BEGIN');
        transactionStarted = true;
        await postgres.query(
          'INSERT INTO interactive_transactions (id, account, kind, asset_code, amount, status, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)',
          [
            transaction.id,
            transaction.account,
            transaction.kind,
            transaction.assetCode,
            transaction.amount,
            transaction.status,
            transaction.createdAt,
            updatedAt,
          ],
        );
        if (input.interactiveSession) {
          const session = input.interactiveSession;
          await postgres.query(
            "INSERT INTO interactive_sessions (id, account, transaction_id, actions, consumed_actions, expires_at, revoked_at, created_at) VALUES ($1, $2, $3, $4::jsonb, '[]'::jsonb, $5, NULL, $6)",
            [
              session.id,
              session.account,
              session.transactionId,
              JSON.stringify([...new Set(session.actions)]),
              session.expiresAt,
              nowIso(),
            ],
          );
        }
        const completed = await postgres.query<{ id: string }>(
          "UPDATE idempotency_keys SET status = 'completed', status_code = $1, response_body = $2 WHERE scope = $3 AND idempotency_key = $4 AND request_hash = $5 AND status = 'pending' RETURNING id",
          [
            input.idempotency.statusCode,
            input.idempotency.responseBody,
            input.idempotency.scope,
            input.idempotency.idempotencyKey,
            input.idempotency.requestHash,
          ],
        );
        if (completed.rows.length !== 1) {
          throw new ConfigError('Pending idempotency reservation was not found');
        }
        await postgres.query('COMMIT');
        transactionStarted = false;
      } catch (error) {
        operationError = error;
        if (transactionStarted) {
          try {
            await postgres.query('ROLLBACK');
          } catch (rollbackError) {
            operationError = new AggregateError([error, rollbackError], 'Deposit rollback failed', {
              cause: error,
            });
          }
        }
      }

      try {
        await postgres.end();
      } catch (endError) {
        if (operationError) {
          throw new AggregateError(
            [operationError, endError],
            'Deposit connection cleanup failed',
            { cause: endError },
          );
        }
        throw endError;
      }

      if (operationError) {
        throw operationError;
      }
    }

    return {
      ...transaction,
      createdAt: transaction.createdAt,
      updatedAt,
    };
  }

  public async deletePendingIdempotencyRecord(
    scope: string,
    idempotencyKey: string,
    requestHash: string,
  ): Promise<void> {
    if (this.sqlite) {
      this.sqlite
        .prepare(
          "DELETE FROM idempotency_keys WHERE scope = ? AND idempotency_key = ? AND request_hash = ? AND status = 'pending'",
        )
        .run(scope, idempotencyKey, requestHash);
      return;
    }

    await this.requirePostgres().query(
      "DELETE FROM idempotency_keys WHERE scope = $1 AND idempotency_key = $2 AND request_hash = $3 AND status = 'pending'",
      [scope, idempotencyKey, requestHash],
    );
  }

  public async insertOrGetWebhookEvent(input: {
    id: string;
    eventId: string;
    provider: string;
    payload: Record<string, unknown>;
    operationKey?: string;
  }): Promise<{ record: WebhookEventRecord; inserted: boolean }> {
    const createdAt = nowIso();
    const eventId = input.eventId.trim();
    const provider = input.provider.trim() || 'generic';
    const operationKey = input.operationKey?.trim() || null;

    if (this.sqlite) {
      // Provider-plus-event identity: a shared event_id from a different
      // provider refers to an unrelated event and must be inserted separately.
      const existing = this.sqlite
        .prepare('SELECT * FROM webhook_events WHERE provider = ? AND event_id = ? LIMIT 1')
        .get(provider, eventId) as Record<string, unknown> | null;

      if (existing) {
        const record = this.mapWebhookRow(existing);

        if (record.status === 'processed') {
          return { record, inserted: false };
        }

        if (record.status === 'failed') {
          // Compare-and-set: only claim execution if the row is still 'failed'.
          // A concurrent retry may have already flipped the status to 'pending',
          // in which case changes === 0 and this caller loses the race.
          const cas = this.sqlite
            .prepare(
              "UPDATE webhook_events SET payload = ?, status = 'pending', error_message = NULL, processed_at = NULL, attempt_number = CASE WHEN attempt_number = 0 THEN 1 ELSE attempt_number END, attempt_id = NULL, lease_owner = NULL, lease_expires_at = NULL, operation_key = COALESCE(operation_key, ?) WHERE id = ? AND status = 'failed'",
            )
            .run(JSON.stringify(input.payload), operationKey, record.id);

          if (cas.changes === 0) {
            // Lost the race - return the current stored record without executing callbacks.
            const current = this.sqlite
              .prepare('SELECT * FROM webhook_events WHERE id = ? LIMIT 1')
              .get(record.id) as Record<string, unknown> | null;

            if (!current) {
              throw new ConfigError('Failed to retry failed webhook event');
            }

            return { record: this.mapWebhookRow(current), inserted: false };
          }

          const refreshed = this.sqlite
            .prepare('SELECT * FROM webhook_events WHERE id = ? LIMIT 1')
            .get(record.id) as Record<string, unknown> | null;

          if (!refreshed) {
            throw new ConfigError('Failed to retry failed webhook event');
          }

          return { record: this.mapWebhookRow(refreshed), inserted: true };
        }

        return { record, inserted: false };
      }

      this.sqlite
        .prepare(
          'INSERT INTO webhook_events (id, event_id, provider, payload, status, error_message, processed_at, created_at, operation_key) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?, ?)',
        )
        .run(
          input.id,
          eventId,
          provider,
          JSON.stringify(input.payload),
          'pending',
          createdAt,
          operationKey,
        );

      const row = this.sqlite
        .prepare('SELECT * FROM webhook_events WHERE id = ? LIMIT 1')
        .get(input.id) as Record<string, unknown> | null;

      if (!row) {
        throw new ConfigError('Failed to insert or retrieve webhook event');
      }

      return { record: this.mapWebhookRow(row), inserted: true };
    }

    // Provider-plus-event identity: same composite key as the SQLite path.
    const existingPg = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM webhook_events WHERE provider = $1 AND event_id = $2 LIMIT 1',
      [provider, eventId],
    );

    const existingRow = existingPg.rows[0];
    if (existingRow) {
      const record = this.mapWebhookRow(existingRow);

      if (record.status === 'processed') {
        return { record, inserted: false };
      }

      if (record.status === 'failed') {
        // Compare-and-set: only claim execution if the row is still 'failed'.
        // RETURNING id lets us detect whether the UPDATE matched any row.
        const cas = await this.requirePostgres().query<{ id: string }>(
          "UPDATE webhook_events SET payload = $1::jsonb, status = 'pending', error_message = NULL, processed_at = NULL, attempt_number = CASE WHEN attempt_number = 0 THEN 1 ELSE attempt_number END, attempt_id = NULL, lease_owner = NULL, lease_expires_at = NULL, operation_key = COALESCE(operation_key, $2) WHERE id = $3 AND status = 'failed' RETURNING id",
          [JSON.stringify(input.payload), operationKey, record.id],
        );

        if (cas.rows.length === 0) {
          // Lost the race - return the current stored record without executing callbacks.
          const currentPg = await this.requirePostgres().query<Record<string, unknown>>(
            'SELECT * FROM webhook_events WHERE id = $1 LIMIT 1',
            [record.id],
          );

          const currentRow = currentPg.rows[0];
          if (!currentRow) {
            throw new ConfigError('Failed to retry failed webhook event');
          }

          return { record: this.mapWebhookRow(currentRow), inserted: false };
        }

        const refreshedPg = await this.requirePostgres().query<Record<string, unknown>>(
          'SELECT * FROM webhook_events WHERE id = $1 LIMIT 1',
          [record.id],
        );

        const refreshedRow = refreshedPg.rows[0];
        if (!refreshedRow) {
          throw new ConfigError('Failed to retry failed webhook event');
        }

        return { record: this.mapWebhookRow(refreshedRow), inserted: true };
      }

      return { record, inserted: false };
    }

    const insertedPg = await this.requirePostgres().query<Record<string, unknown>>(
      'INSERT INTO webhook_events (id, event_id, provider, payload, status, error_message, processed_at, created_at, operation_key) VALUES ($1, $2, $3, $4::jsonb, $5, NULL, NULL, $6, $7) ON CONFLICT(provider, event_id) DO NOTHING RETURNING *',
      [
        input.id,
        eventId,
        provider,
        JSON.stringify(input.payload),
        'pending',
        createdAt,
        operationKey,
      ],
    );
    const row =
      insertedPg.rows[0] ??
      (
        await this.requirePostgres().query<Record<string, unknown>>(
          'SELECT * FROM webhook_events WHERE provider = $1 AND event_id = $2 LIMIT 1',
          [provider, eventId],
        )
      ).rows[0];
    if (!row) {
      throw new ConfigError('Failed to insert or retrieve webhook event');
    }

    return { record: this.mapWebhookRow(row), inserted: insertedPg.rows.length > 0 };
  }

  public async claimWebhookEventAttempt(input: {
    id: string;
    attemptId: string;
    leaseOwner: string;
    leaseExpiresAt: string;
    nowIso?: string;
  }): Promise<WebhookEventRecord | null> {
    const now = input.nowIso ?? nowIso();

    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          "UPDATE webhook_events SET attempt_id = ?, attempt_number = attempt_number + 1, lease_owner = ?, lease_expires_at = ? WHERE id = ? AND status = 'pending' AND attempt_number = 0 AND (lease_expires_at IS NULL OR lease_expires_at < ?)",
        )
        .run(input.attemptId, input.leaseOwner, input.leaseExpiresAt, input.id, now);

      if (result.changes === 0) {
        return null;
      }

      const row = this.sqlite
        .prepare('SELECT * FROM webhook_events WHERE id = ? LIMIT 1')
        .get(input.id) as Record<string, unknown> | null;

      return row ? this.mapWebhookRow(row) : null;
    }

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      "UPDATE webhook_events SET attempt_id = $1, attempt_number = attempt_number + 1, lease_owner = $2, lease_expires_at = $3 WHERE id = $4 AND status = 'pending' AND attempt_number = 0 AND (lease_expires_at IS NULL OR lease_expires_at < $5) RETURNING *",
      [input.attemptId, input.leaseOwner, input.leaseExpiresAt, input.id, now],
    );

    const row = response.rows[0];
    return row ? this.mapWebhookRow(row) : null;
  }

  public async claimWebhookAttempt(input: {
    id: string;
    leaseOwner: string;
    leaseDurationMs: number;
  }): Promise<WebhookEventRecord | null> {
    if (
      !Number.isSafeInteger(input.leaseDurationMs) ||
      input.leaseDurationMs <= 0 ||
      input.leaseDurationMs > 86400000
    ) {
      throw new RangeError('Webhook lease duration must be a positive safe integer');
    }
    const attemptId = randomUUID();
    if (this.sqlite) {
      const row = this.sqlite
        .prepare(
          `UPDATE webhook_events SET attempt_id = ?, attempt_number = attempt_number + 1, lease_owner = ?,
        lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ? || ' seconds') WHERE id = ? AND status = 'pending'
        AND attempt_number = 0 AND (lease_expires_at IS NULL OR lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) RETURNING *`,
        )
        .get(attemptId, input.leaseOwner, input.leaseDurationMs / 1000, input.id) as Record<
        string,
        unknown
      > | null;
      return row ? this.mapWebhookRow(row) : null;
    }
    const response = await this.requirePostgres().query<Record<string, unknown>>(
      `UPDATE webhook_events SET attempt_id = $1, attempt_number = attempt_number + 1, lease_owner = $2,
      lease_expires_at = clock_timestamp() + ($3 * interval '1 millisecond') WHERE id = $4 AND status = 'pending' AND attempt_number = 0
      AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp()) RETURNING *`,
      [attemptId, input.leaseOwner, input.leaseDurationMs, input.id],
    );
    return response.rows[0] ? this.mapWebhookRow(response.rows[0]) : null;
  }

  public async claimWebhookRecovery(input: {
    id: string;
    leaseOwner: string;
    leaseDurationMs: number;
  }): Promise<WebhookEventRecord | null> {
    if (
      !input.id.trim() ||
      !input.leaseOwner.trim() ||
      !Number.isSafeInteger(input.leaseDurationMs) ||
      input.leaseDurationMs < 1 ||
      input.leaseDurationMs > 86400000
    )
      throw new RangeError('Invalid webhook recovery lease');
    const attemptId = randomUUID();
    if (this.sqlite) {
      const row = this.sqlite
        .prepare(
          `UPDATE webhook_events SET status = 'unresolved', attempt_id = ?, attempt_number = attempt_number + 1, lease_owner = ?,
        lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ? || ' seconds')
        WHERE id = ? AND attempt_number > 0 AND status IN ('pending', 'failed', 'unresolved')
        AND (lease_expires_at IS NULL OR lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) RETURNING *`,
        )
        .get(attemptId, input.leaseOwner, input.leaseDurationMs / 1000, input.id) as Record<
        string,
        unknown
      > | null;
      return row ? this.mapWebhookRow(row) : null;
    }
    const response = await this.requirePostgres().query<Record<string, unknown>>(
      `UPDATE webhook_events SET status = 'unresolved', attempt_id = $1, attempt_number = attempt_number + 1, lease_owner = $2,
      lease_expires_at = clock_timestamp() + ($3 * interval '1 millisecond') WHERE id = $4 AND attempt_number > 0 AND status IN ('pending', 'failed', 'unresolved')
      AND (lease_expires_at IS NULL OR lease_expires_at <= clock_timestamp()) RETURNING *`,
      [attemptId, input.leaseOwner, input.leaseDurationMs, input.id],
    );
    return response.rows[0] ? this.mapWebhookRow(response.rows[0]) : null;
  }

  public async completeWebhookRecovery(input: {
    id: string;
    attemptId: string;
    leaseOwner: string;
    status: 'processed' | 'failed' | 'unresolved';
    result: PaymentRailOperation | null;
  }): Promise<boolean> {
    const parsed = input.result === null ? null : parseRecoveredOperation(input.result);
    if (
      !['processed', 'failed', 'unresolved'].includes(input.status) ||
      (input.result !== null && parsed === null) ||
      (parsed === null && input.status !== 'unresolved') ||
      (parsed?.status === 'succeeded' && input.status !== 'processed') ||
      (parsed?.status === 'failed' && input.status !== 'failed') ||
      ((parsed?.status === 'pending' || parsed?.status === 'unknown') &&
        input.status !== 'unresolved')
    ) {
      throw new RangeError('Invalid webhook recovery result');
    }
    const result = parsed === null ? null : JSON.stringify(parsed);
    if (this.sqlite) {
      const updated = this.sqlite
        .prepare(
          `UPDATE webhook_events SET status = ?, recovery_result = ?, processed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
        lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND attempt_id = ? AND lease_owner = ? AND status = 'unresolved'
        AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        AND (? IS NULL OR (COALESCE(operation_key, provider || ':' || event_id) = ? AND provider = ?))`,
        )
        .run(
          input.status,
          result,
          input.id,
          input.attemptId,
          input.leaseOwner,
          parsed?.operationId ?? null,
          parsed?.operationId ?? null,
          parsed?.provider ?? null,
        );
      return updated.changes > 0;
    }
    const updated = await this.requirePostgres().query<{ id: string }>(
      `UPDATE webhook_events SET status = $1, recovery_result = $2::jsonb, processed_at = clock_timestamp(),
      lease_owner = NULL, lease_expires_at = NULL WHERE id = $3 AND attempt_id = $4 AND lease_owner = $5 AND status = 'unresolved'
      AND lease_expires_at > clock_timestamp()
      AND ($6::text IS NULL OR (COALESCE(operation_key, provider || ':' || event_id) = $6 AND provider = $7)) RETURNING id`,
      [
        input.status,
        result,
        input.id,
        input.attemptId,
        input.leaseOwner,
        parsed?.operationId ?? null,
        parsed?.provider ?? null,
      ],
    );
    return updated.rows.length > 0;
  }

  public async completeWebhookAttempt(input: {
    id: string;
    attemptId: string;
    leaseOwner: string;
    status: 'processed' | 'failed' | 'unresolved';
    errorMessage?: string;
  }): Promise<boolean> {
    const processedAt = nowIso();
    const errorMessage = input.errorMessage ?? null;

    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          "UPDATE webhook_events SET status = ?, error_message = ?, processed_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND attempt_id = ? AND lease_owner = ? AND status = 'pending' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
        )
        .run(input.status, errorMessage, processedAt, input.id, input.attemptId, input.leaseOwner);
      return result.changes > 0;
    }

    const result = await this.requirePostgres().query<{ id: string }>(
      "UPDATE webhook_events SET status = $1, error_message = $2, processed_at = $3, lease_owner = NULL, lease_expires_at = NULL WHERE id = $4 AND attempt_id = $5 AND lease_owner = $6 AND status = 'pending' AND lease_expires_at > clock_timestamp() RETURNING id",
      [input.status, errorMessage, processedAt, input.id, input.attemptId, input.leaseOwner],
    );
    return result.rows.length > 0;
  }

  public async updateWebhookEventStatus(input: {
    id: string;
    status: 'processed' | 'failed' | 'unresolved';
    errorMessage?: string;
    attemptId?: string;
  }): Promise<void> {
    const processedAt = nowIso();
    const errorMessage = input.errorMessage ?? null;

    if (this.sqlite) {
      if (input.attemptId) {
        this.sqlite
          .prepare(
            'UPDATE webhook_events SET status = ?, error_message = ?, processed_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ? AND attempt_id = ?',
          )
          .run(input.status, errorMessage, processedAt, input.id, input.attemptId);
        return;
      }

      this.sqlite
        .prepare(
          'UPDATE webhook_events SET status = ?, error_message = ?, processed_at = ?, lease_owner = NULL, lease_expires_at = NULL WHERE id = ?',
        )
        .run(input.status, errorMessage, processedAt, input.id);
      return;
    }

    if (input.attemptId) {
      await this.requirePostgres().query(
        'UPDATE webhook_events SET status = $1, error_message = $2, processed_at = $3, lease_owner = NULL, lease_expires_at = NULL WHERE id = $4 AND attempt_id = $5',
        [input.status, errorMessage, processedAt, input.id, input.attemptId],
      );
      return;
    }

    await this.requirePostgres().query(
      'UPDATE webhook_events SET status = $1, error_message = $2, processed_at = $3, lease_owner = NULL, lease_expires_at = NULL WHERE id = $4',
      [input.status, errorMessage, processedAt, input.id],
    );
  }

  public async insertWatcherTask(input: {
    id: string;
    watcherName: string;
    payload: Record<string, unknown>;
  }): Promise<void> {
    const createdAt = nowIso();

    if (this.sqlite) {
      this.sqlite
        .prepare(
          'INSERT INTO watcher_tasks (id, watcher_name, payload, status, error_message, processed_at, created_at) VALUES (?, ?, ?, ?, NULL, NULL, ?)',
        )
        .run(input.id, input.watcherName, JSON.stringify(input.payload), 'pending', createdAt);
      return;
    }

    await this.requirePostgres().query(
      'INSERT INTO watcher_tasks (id, watcher_name, payload, status, error_message, processed_at, created_at) VALUES ($1, $2, $3::jsonb, $4, NULL, NULL, $5)',
      [input.id, input.watcherName, JSON.stringify(input.payload), 'pending', createdAt],
    );
  }

  public async listPendingWatcherTasks(limit: number): Promise<WatcherTaskRecord[]> {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError('Watcher task limit must be a positive safe integer');
    }

    if (this.sqlite) {
      const rows = this.sqlite
        .prepare('SELECT * FROM watcher_tasks WHERE status = ? ORDER BY created_at ASC LIMIT ?')
        .all('pending', limit) as Record<string, unknown>[];

      return rows.map((row) => this.mapWatcherRow(row));
    }

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM watcher_tasks WHERE status = $1 ORDER BY created_at ASC LIMIT $2',
      ['pending', limit],
    );

    return response.rows.map((row) => this.mapWatcherRow(row));
  }

  public async updateWatcherTaskStatus(input: {
    id: string;
    status: 'processed' | 'failed';
    errorMessage?: string;
  }): Promise<void> {
    const processedAt = nowIso();
    const errorMessage = input.errorMessage ?? null;

    if (this.sqlite) {
      this.sqlite
        .prepare(
          'UPDATE watcher_tasks SET status = ?, error_message = ?, processed_at = ? WHERE id = ?',
        )
        .run(input.status, errorMessage, processedAt, input.id);
      return;
    }

    await this.requirePostgres().query(
      'UPDATE watcher_tasks SET status = $1, error_message = $2, processed_at = $3 WHERE id = $4',
      [input.status, errorMessage, processedAt, input.id],
    );
  }

  public async countProcessedWatcherTasks(): Promise<number> {
    if (this.sqlite) {
      const row = this.sqlite
        .prepare("SELECT COUNT(*) AS count FROM watcher_tasks WHERE status = 'processed'")
        .get() as Record<string, unknown>;
      return Number(row.count ?? 0);
    }

    const response = await this.requirePostgres().query<Record<string, unknown>>(
      "SELECT COUNT(*)::int AS count FROM watcher_tasks WHERE status = 'processed'",
    );
    return Number(response.rows[0]?.count ?? 0);
  }

  public async insertRefundOperation(record: RefundRecord): Promise<void> {
    if (!record.operationId.trim() || !['pending', 'completed', 'failed'].includes(record.status)) {
      throw new ConfigError('Invalid refund operation');
    }
    serializeRefunds(record.transactionId, [{ ...record, status: 'completed' }]);
    const values = [
      record.operationId,
      record.transactionId,
      record.paymentId,
      record.paymentIdType,
      record.amount,
      record.fee,
      record.status,
      record.transactionId,
    ];
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          `INSERT INTO refund_operations
        (operation_id, transaction_id, payment_id, payment_id_type, amount, fee, status)
        SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM interactive_transactions WHERE id = ?)`,
        )
        .run(...values);
      if (result.changes !== 1) throw new ConfigError('Refund transaction not found');
      return;
    }
    const result = await this.requirePostgres().query(
      `INSERT INTO refund_operations
      (operation_id, transaction_id, payment_id, payment_id_type, amount, fee, status)
      SELECT $1, $2, $3, $4, $5, $6, $7 WHERE EXISTS (SELECT 1 FROM interactive_transactions WHERE id = $8)`,
      values,
    );
    if (result.rowCount !== 1) throw new ConfigError('Refund transaction not found');
  }

  public async listRefundOperations(transactionId: string): Promise<RefundRecord[]> {
    const rows = this.sqlite
      ? (this.sqlite
          .prepare('SELECT * FROM refund_operations WHERE transaction_id = ? ORDER BY operation_id')
          .all(transactionId) as Record<string, unknown>[])
      : (
          await this.requirePostgres().query<Record<string, unknown>>(
            'SELECT * FROM refund_operations WHERE transaction_id = $1 ORDER BY operation_id',
            [transactionId],
          )
        ).rows;
    return rows.map((row) => {
      const status = String(row.status);
      const paymentIdType = String(row.payment_id_type);
      if (
        !['pending', 'completed', 'failed'].includes(status) ||
        !['stellar', 'external'].includes(paymentIdType)
      )
        throw new ConfigError('Invalid persisted refund operation');
      return {
        operationId: String(row.operation_id),
        transactionId: String(row.transaction_id),
        paymentId: String(row.payment_id),
        paymentIdType: paymentIdType as RefundRecord['paymentIdType'],
        amount: String(row.amount),
        fee: String(row.fee),
        status: status as RefundRecord['status'],
      };
    });
  }

  public async finishRefundOperation(
    operationId: string,
    status: 'completed' | 'failed',
  ): Promise<boolean> {
    if (!['completed', 'failed'].includes(status)) throw new ConfigError('Invalid refund status');
    if (this.sqlite) {
      return (
        this.sqlite
          .prepare(
            "UPDATE refund_operations SET status = ? WHERE operation_id = ? AND status = 'pending'",
          )
          .run(status, operationId).changes === 1
      );
    }
    const result = await this.requirePostgres().query(
      "UPDATE refund_operations SET status = $1 WHERE operation_id = $2 AND status = 'pending'",
      [status, operationId],
    );
    return result.rowCount === 1;
  }

  public async insertOrGetSettlementJob(input: {
    id: string;
    operationId: string;
    payloadRef: string;
  }): Promise<{ record: SettlementJobRecord; inserted: boolean }> {
    const createdAt = nowIso();
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          "INSERT INTO settlement_jobs (id, operation_id, payload_ref, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?) ON CONFLICT(operation_id) DO NOTHING",
        )
        .run(input.id, input.operationId, input.payloadRef, createdAt, createdAt);
      const row = this.sqlite
        .prepare('SELECT * FROM settlement_jobs WHERE operation_id = ? LIMIT 1')
        .get(input.operationId) as Record<string, unknown> | null;
      if (!row) throw new ConfigError('Failed to insert or retrieve settlement job');
      const record = this.mapSettlementJobRow(row);
      if (record.payloadRef !== input.payloadRef) {
        throw new ConfigError(
          'Settlement operation identity already exists with a different payload reference',
        );
      }
      return { record, inserted: result.changes > 0 };
    }

    const result = await this.requirePostgres().query(
      "INSERT INTO settlement_jobs (id, operation_id, payload_ref, status, created_at, updated_at) VALUES ($1, $2, $3, 'pending', $4, $4) ON CONFLICT(operation_id) DO NOTHING RETURNING id",
      [input.id, input.operationId, input.payloadRef, createdAt],
    );
    const response = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM settlement_jobs WHERE operation_id = $1 LIMIT 1',
      [input.operationId],
    );
    const row = response.rows[0];
    if (!row) throw new ConfigError('Failed to insert or retrieve settlement job');
    const record = this.mapSettlementJobRow(row);
    if (record.payloadRef !== input.payloadRef) {
      throw new ConfigError(
        'Settlement operation identity already exists with a different payload reference',
      );
    }
    return { record, inserted: result.rows.length > 0 };
  }

  public async getSettlementJobByOperationId(
    operationId: string,
  ): Promise<SettlementJobRecord | null> {
    if (this.sqlite) {
      const row = this.sqlite
        .prepare('SELECT * FROM settlement_jobs WHERE operation_id = ? LIMIT 1')
        .get(operationId) as Record<string, unknown> | null;
      return row ? this.mapSettlementJobRow(row) : null;
    }
    const response = await this.requirePostgres().query<Record<string, unknown>>(
      'SELECT * FROM settlement_jobs WHERE operation_id = $1 LIMIT 1',
      [operationId],
    );
    return response.rows[0] ? this.mapSettlementJobRow(response.rows[0]) : null;
  }

  public async listPendingSettlementJobs(limit: number): Promise<SettlementJobRecord[]> {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError('Settlement job limit must be a positive safe integer');
    }
    if (this.sqlite) {
      const rows = this.sqlite
        .prepare(
          "SELECT * FROM settlement_jobs WHERE status = 'pending' ORDER BY created_at ASC, operation_id ASC LIMIT ?",
        )
        .all(limit) as Record<string, unknown>[];
      return rows.map((row) => this.mapSettlementJobRow(row));
    }
    const response = await this.requirePostgres().query<Record<string, unknown>>(
      "SELECT * FROM settlement_jobs WHERE status = 'pending' ORDER BY created_at ASC, operation_id ASC LIMIT $1",
      [limit],
    );
    return response.rows.map((row) => this.mapSettlementJobRow(row));
  }

  /** Age of the oldest claimable job, measured by the database clock. */
  public async getOldestClaimableSettlementJobAgeMs(): Promise<number | null> {
    if (this.sqlite) {
      const row = this.sqlite
        .prepare(
          `SELECT CASE WHEN MIN(created_at) IS NULL THEN NULL ELSE
         MAX(0, CAST(ROUND((julianday('now') - julianday(MIN(created_at))) * 86400000) AS INTEGER))
         END AS age FROM settlement_jobs WHERE (status = 'pending' AND
         (eligible_at IS NULL OR eligible_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) OR
         (status = 'processing' AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
        )
        .get() as { age: number | null };
      return row.age;
    }
    const result = await this.requirePostgres().query<{ age: string | number | null }>(
      `SELECT CASE WHEN MIN(created_at) IS NULL THEN NULL ELSE
       GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - MIN(created_at))) * 1000))
       END AS age FROM settlement_jobs WHERE (status = 'pending' AND
       (eligible_at IS NULL OR eligible_at <= clock_timestamp())) OR
       (status = 'processing' AND lease_expires_at <= clock_timestamp())`,
    );
    const age = result.rows[0]?.age;
    return age == null ? null : Number(age);
  }

  public async listClaimableSettlementJobs(limit: number): Promise<SettlementJobRecord[]> {
    if (!Number.isSafeInteger(limit) || limit <= 0) {
      throw new RangeError('Settlement job limit must be a positive safe integer');
    }
    if (this.sqlite) {
      const rows = this.sqlite
        .prepare(
          `SELECT * FROM settlement_jobs WHERE (status = 'pending' AND
        (eligible_at IS NULL OR eligible_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) OR
        (status = 'processing' AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        ORDER BY created_at ASC, operation_id ASC LIMIT ?`,
        )
        .all(limit) as Record<string, unknown>[];
      return rows.map((row) => this.mapSettlementJobRow(row));
    }
    const result = await this.requirePostgres().query<Record<string, unknown>>(
      `SELECT * FROM settlement_jobs WHERE (status = 'pending' AND
      (eligible_at IS NULL OR eligible_at <= clock_timestamp())) OR
      (status = 'processing' AND lease_expires_at <= clock_timestamp())
      ORDER BY created_at ASC, operation_id ASC LIMIT $1`,
      [limit],
    );
    return result.rows.map((row) => this.mapSettlementJobRow(row));
  }

  public async claimSettlementJob(input: {
    operationId: string;
    owner: string;
    durationMs: number;
  }): Promise<SettlementJobLease | null> {
    this.validateSettlementLeaseInput(input.operationId, input.owner, input.durationMs);
    const token = randomUUID();
    let row: Record<string, unknown> | null;
    if (this.sqlite) {
      row = this.sqlite
        .prepare(
          `UPDATE settlement_jobs SET status = 'processing', lease_owner = ?, lease_token = ?,
        lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ? || ' seconds'),
        lease_attempt = lease_attempt + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        WHERE operation_id = ? AND ((status = 'pending' AND
        (eligible_at IS NULL OR eligible_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) OR (status = 'processing' AND
        lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))) RETURNING *`,
        )
        .get(input.owner, token, input.durationMs / 1000, input.operationId) as Record<
        string,
        unknown
      > | null;
    } else {
      const result = await this.requirePostgres().query<Record<string, unknown>>(
        `UPDATE settlement_jobs SET status = 'processing', lease_owner = $1, lease_token = $2,
        lease_expires_at = clock_timestamp() + ($3 * interval '1 millisecond'), lease_attempt = lease_attempt + 1,
        updated_at = clock_timestamp() WHERE operation_id = $4 AND ((status = 'pending' AND
        (eligible_at IS NULL OR eligible_at <= clock_timestamp())) OR
        (status = 'processing' AND lease_expires_at <= clock_timestamp())) RETURNING *`,
        [input.owner, token, input.durationMs, input.operationId],
      );
      row = result.rows[0] ?? null;
    }
    if (!row) return null;
    const expires = row.lease_expires_at;
    return {
      job: this.mapSettlementJobRow(row),
      owner: input.owner,
      token,
      expiresAt: expires instanceof Date ? expires.toISOString() : String(expires),
      attempt: Number(row.lease_attempt),
    };
  }

  public async heartbeatSettlementJob(input: {
    operationId: string;
    token: string;
    durationMs: number;
  }): Promise<boolean> {
    this.validateSettlementLeaseInput(input.operationId, input.token, input.durationMs);
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          `UPDATE settlement_jobs SET lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || ? || ' seconds'),
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE operation_id = ? AND lease_token = ?
        AND status = 'processing' AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        )
        .run(input.durationMs / 1000, input.operationId, input.token);
      return result.changes > 0;
    }
    const result = await this.requirePostgres().query<{ operation_id: string }>(
      `UPDATE settlement_jobs SET lease_expires_at = clock_timestamp() + ($1 * interval '1 millisecond'),
      updated_at = clock_timestamp() WHERE operation_id = $2 AND lease_token = $3 AND status = 'processing'
      AND lease_expires_at > clock_timestamp() RETURNING operation_id`,
      [input.durationMs, input.operationId, input.token],
    );
    return result.rows.length > 0;
  }

  public async finishSettlementJob(input: {
    operationId: string;
    token: string;
    status: 'pending' | 'completed' | 'failed';
    eligibleAt?: string;
  }): Promise<boolean> {
    if (
      !input.operationId.trim() ||
      !input.token.trim() ||
      !['pending', 'completed', 'failed'].includes(input.status)
    ) {
      throw new RangeError('Invalid settlement lease completion');
    }
    if (
      input.eligibleAt !== undefined &&
      (input.status !== 'pending' ||
        !Number.isFinite(Date.parse(input.eligibleAt)) ||
        new Date(input.eligibleAt).toISOString() !== input.eligibleAt)
    ) {
      throw new RangeError('Settlement eligibility must be a UTC ISO timestamp for pending jobs');
    }
    if (this.sqlite) {
      const result = this.sqlite
        .prepare(
          `UPDATE settlement_jobs SET status = ?, eligible_at = ?, lease_owner = NULL, lease_token = NULL, lease_expires_at = NULL,
        updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE operation_id = ? AND lease_token = ? AND status = 'processing'
        AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        )
        .run(input.status, input.eligibleAt ?? null, input.operationId, input.token);
      return result.changes > 0;
    }
    const result = await this.requirePostgres().query<{ operation_id: string }>(
      `UPDATE settlement_jobs SET status = $1, eligible_at = $4, lease_owner = NULL, lease_token = NULL,
      lease_expires_at = NULL, updated_at = clock_timestamp() WHERE operation_id = $2 AND lease_token = $3
      AND status = 'processing' AND lease_expires_at > clock_timestamp() RETURNING operation_id`,
      [input.status, input.operationId, input.token, input.eligibleAt ?? null],
    );
    return result.rows.length > 0;
  }

  public async reserveStellarSequence(input: {
    accountId: string;
    networkSequence: string;
    operationId: string;
    payloadHash: string;
    owner: string;
    durationMs: number;
  }): Promise<StellarSequenceLease | null> {
    const networkSequence = this.validateStellarSequenceInput(input);
    const payloadHash = input.payloadHash.toLowerCase();
    const token = randomUUID();
    if (this.sqlite) {
      const database = this.sqlite;
      const reserve = database.transaction((): StellarSequenceLease | null => {
        database
          .prepare(
            'INSERT INTO stellar_account_sequences (account_id, last_sequence) VALUES (?, ?) ON CONFLICT(account_id) DO NOTHING',
          )
          .run(input.accountId, input.networkSequence);
        const account = database
          .prepare('SELECT * FROM stellar_account_sequences WHERE account_id = ? LIMIT 1')
          .get(input.accountId) as Record<string, unknown> | null;
        if (!account) throw new ConfigError('Failed to reserve Stellar account sequence');

        const activeOperationId = account.active_operation_id;
        if (typeof activeOperationId === 'string') {
          if (activeOperationId !== input.operationId) return null;
          const operation = database
            .prepare('SELECT * FROM stellar_sequence_operations WHERE operation_id = ? LIMIT 1')
            .get(input.operationId) as Record<string, unknown> | null;
          if (
            !operation ||
            operation.status !== 'pending' ||
            operation.account_id !== input.accountId ||
            operation.payload_hash !== payloadHash
          ) {
            throw new ConfigError('Stellar sequence operation identity was reused');
          }
          const updated = database
            .prepare(
              `UPDATE stellar_sequence_operations SET lease_owner = ?, lease_token = ?,
                lease_expires_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || (? / 1000.0) || ' seconds'),
                lease_attempt = lease_attempt + 1 WHERE operation_id = ? AND status = 'pending'
                AND lease_expires_at <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now') RETURNING *`,
            )
            .get(input.owner, token, input.durationMs, input.operationId) as Record<
            string,
            unknown
          > | null;
          if (!updated) return null;
          database
            .prepare(
              `UPDATE stellar_account_sequences SET lease_owner = ?, lease_token = ?,
                lease_expires_at = ? WHERE account_id = ? AND active_operation_id = ?`,
            )
            .run(
              input.owner,
              token,
              String(updated.lease_expires_at),
              input.accountId,
              input.operationId,
            );
          return this.mapStellarSequenceLease(updated);
        }

        const existingOperation = database
          .prepare('SELECT * FROM stellar_sequence_operations WHERE operation_id = ? LIMIT 1')
          .get(input.operationId) as Record<string, unknown> | null;
        if (existingOperation) {
          if (
            existingOperation.account_id !== input.accountId ||
            existingOperation.payload_hash !== payloadHash
          ) {
            throw new ConfigError('Stellar sequence operation identity was reused');
          }
          return null;
        }

        const lastSequence = BigInt(String(account.last_sequence));
        const sequence = (networkSequence > lastSequence ? networkSequence : lastSequence) + 1n;
        this.validateStellarSequence(sequence);
        const operation = database
          .prepare(
            `INSERT INTO stellar_sequence_operations
              (operation_id, account_id, payload_hash, sequence, status, lease_owner, lease_token, lease_expires_at, lease_attempt)
              VALUES (?, ?, ?, ?, 'pending', ?, ?, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+' || (? / 1000.0) || ' seconds'), 1)
              RETURNING *`,
          )
          .get(
            input.operationId,
            input.accountId,
            payloadHash,
            sequence.toString(),
            input.owner,
            token,
            input.durationMs,
          ) as Record<string, unknown> | null;
        if (!operation) throw new ConfigError('Failed to create Stellar sequence operation');
        database
          .prepare(
            `UPDATE stellar_account_sequences SET last_sequence = ?, active_operation_id = ?,
              lease_owner = ?, lease_token = ?, lease_expires_at = ? WHERE account_id = ? AND active_operation_id IS NULL`,
          )
          .run(
            sequence.toString(),
            input.operationId,
            input.owner,
            token,
            String(operation.lease_expires_at),
            input.accountId,
          );
        return this.mapStellarSequenceLease(operation);
      });
      return reserve();
    }

    const postgres = this.requirePostgres();
    await postgres.query('BEGIN');
    try {
      await postgres.query(
        'INSERT INTO stellar_account_sequences (account_id, last_sequence) VALUES ($1, $2) ON CONFLICT(account_id) DO NOTHING',
        [input.accountId, input.networkSequence],
      );
      const accountResult = await postgres.query<Record<string, unknown>>(
        'SELECT * FROM stellar_account_sequences WHERE account_id = $1 FOR UPDATE',
        [input.accountId],
      );
      const account = accountResult.rows[0];
      if (!account) throw new ConfigError('Failed to reserve Stellar account sequence');

      if (typeof account.active_operation_id === 'string') {
        if (account.active_operation_id !== input.operationId) {
          await postgres.query('ROLLBACK');
          return null;
        }
        const updated = await postgres.query<Record<string, unknown>>(
          `UPDATE stellar_sequence_operations SET lease_owner = $1, lease_token = $2,
            lease_expires_at = clock_timestamp() + ($3 * interval '1 millisecond'), lease_attempt = lease_attempt + 1
            WHERE operation_id = $4 AND account_id = $5 AND payload_hash = $6 AND status = 'pending'
              AND lease_expires_at <= clock_timestamp() RETURNING *`,
          [input.owner, token, input.durationMs, input.operationId, input.accountId, payloadHash],
        );
        const operation = updated.rows[0];
        if (!operation) {
          const existing = await postgres.query<Record<string, unknown>>(
            'SELECT account_id, payload_hash, status FROM stellar_sequence_operations WHERE operation_id = $1',
            [input.operationId],
          );
          const existingOperation = existing.rows[0];
          await postgres.query('ROLLBACK');
          if (
            existingOperation &&
            (existingOperation.account_id !== input.accountId ||
              existingOperation.payload_hash !== payloadHash)
          ) {
            throw new ConfigError('Stellar sequence operation identity was reused');
          }
          return null;
        }
        await postgres.query(
          'UPDATE stellar_account_sequences SET lease_owner = $1, lease_token = $2, lease_expires_at = $3 WHERE account_id = $4 AND active_operation_id = $5',
          [input.owner, token, operation.lease_expires_at, input.accountId, input.operationId],
        );
        await postgres.query('COMMIT');
        return this.mapStellarSequenceLease(operation);
      }

      const existing = await postgres.query<Record<string, unknown>>(
        'SELECT account_id, payload_hash FROM stellar_sequence_operations WHERE operation_id = $1',
        [input.operationId],
      );
      const existingOperation = existing.rows[0];
      if (existingOperation) {
        await postgres.query('ROLLBACK');
        if (
          existingOperation.account_id !== input.accountId ||
          existingOperation.payload_hash !== payloadHash
        ) {
          throw new ConfigError('Stellar sequence operation identity was reused');
        }
        return null;
      }

      const lastSequence = BigInt(String(account.last_sequence));
      const sequence = (networkSequence > lastSequence ? networkSequence : lastSequence) + 1n;
      this.validateStellarSequence(sequence);
      const inserted = await postgres.query<Record<string, unknown>>(
        `INSERT INTO stellar_sequence_operations
          (operation_id, account_id, payload_hash, sequence, status, lease_owner, lease_token, lease_expires_at, lease_attempt)
          VALUES ($1, $2, $3, $4, 'pending', $5, $6, clock_timestamp() + ($7 * interval '1 millisecond'), 1)
          RETURNING *`,
        [
          input.operationId,
          input.accountId,
          payloadHash,
          sequence.toString(),
          input.owner,
          token,
          input.durationMs,
        ],
      );
      const operation = inserted.rows[0];
      if (!operation) throw new ConfigError('Failed to create Stellar sequence operation');
      await postgres.query(
        `UPDATE stellar_account_sequences SET last_sequence = $1, active_operation_id = $2,
          lease_owner = $3, lease_token = $4, lease_expires_at = $5 WHERE account_id = $6 AND active_operation_id IS NULL`,
        [
          sequence.toString(),
          input.operationId,
          input.owner,
          token,
          operation.lease_expires_at,
          input.accountId,
        ],
      );
      await postgres.query('COMMIT');
      return this.mapStellarSequenceLease(operation);
    } catch (error) {
      await postgres.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  public async completeStellarSequenceOperation(input: {
    accountId: string;
    operationId: string;
    token: string;
  }): Promise<boolean> {
    if (!input.accountId.trim() || !input.operationId.trim() || !input.token.trim()) {
      throw new RangeError('Invalid Stellar sequence completion');
    }
    if (this.sqlite) {
      const database = this.sqlite;
      const complete = database.transaction((): boolean => {
        const updated = database
          .prepare(
            `UPDATE stellar_sequence_operations SET status = 'completed'
              WHERE operation_id = ? AND account_id = ? AND lease_token = ? AND status = 'pending'
                AND lease_expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
          )
          .run(input.operationId, input.accountId, input.token);
        if (updated.changes === 0) return false;
        const cleared = database
          .prepare(
            `UPDATE stellar_account_sequences SET active_operation_id = NULL, lease_owner = NULL,
              lease_token = NULL, lease_expires_at = NULL WHERE account_id = ? AND active_operation_id = ? AND lease_token = ?`,
          )
          .run(input.accountId, input.operationId, input.token);
        if (cleared.changes === 0)
          throw new ConfigError('Stellar sequence lease ownership changed');
        return true;
      });
      return complete();
    }

    const postgres = this.requirePostgres();
    await postgres.query('BEGIN');
    try {
      await postgres.query(
        'SELECT account_id FROM stellar_account_sequences WHERE account_id = $1 FOR UPDATE',
        [input.accountId],
      );
      const updated = await postgres.query<Record<string, unknown>>(
        `UPDATE stellar_sequence_operations SET status = 'completed'
          WHERE operation_id = $1 AND account_id = $2 AND lease_token = $3 AND status = 'pending'
            AND lease_expires_at > clock_timestamp() RETURNING operation_id`,
        [input.operationId, input.accountId, input.token],
      );
      if (updated.rows.length === 0) {
        await postgres.query('ROLLBACK');
        return false;
      }
      const cleared = await postgres.query<Record<string, unknown>>(
        `UPDATE stellar_account_sequences SET active_operation_id = NULL, lease_owner = NULL,
          lease_token = NULL, lease_expires_at = NULL WHERE account_id = $1 AND active_operation_id = $2 AND lease_token = $3 RETURNING account_id`,
        [input.accountId, input.operationId, input.token],
      );
      if (cleared.rows.length === 0)
        throw new ConfigError('Stellar sequence lease ownership changed');
      await postgres.query('COMMIT');
      return true;
    } catch (error) {
      await postgres.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  private validateStellarSequenceInput(input: {
    accountId: string;
    networkSequence: string;
    operationId: string;
    payloadHash: string;
    owner: string;
    durationMs: number;
  }): bigint {
    if (
      !input.accountId.trim() ||
      input.accountId.length > 128 ||
      !input.operationId.trim() ||
      input.operationId.length > 255 ||
      !input.owner.trim() ||
      input.owner.length > 255 ||
      !/^[a-fA-F0-9]{64}$/.test(input.payloadHash) ||
      !/^(0|[1-9]\d*)$/.test(input.networkSequence) ||
      input.networkSequence.length > 19 ||
      !Number.isSafeInteger(input.durationMs) ||
      input.durationMs < 1 ||
      input.durationMs > 86400000
    ) {
      throw new RangeError('Invalid Stellar sequence lease parameters');
    }
    const sequence = BigInt(input.networkSequence);
    this.validateStellarSequence(sequence);
    return sequence;
  }

  private validateStellarSequence(sequence: bigint): void {
    if (sequence < 0n || sequence >= 9223372036854775807n) {
      throw new RangeError('Stellar sequence must be below INT64_MAX');
    }
  }

  private mapStellarSequenceLease(row: Record<string, unknown>): StellarSequenceLease {
    const expiresAt = row.lease_expires_at;
    return {
      accountId: String(row.account_id),
      sequence: String(row.sequence),
      operationId: String(row.operation_id),
      payloadHash: String(row.payload_hash),
      owner: String(row.lease_owner),
      token: String(row.lease_token),
      expiresAt: expiresAt instanceof Date ? expiresAt.toISOString() : String(expiresAt),
      attempt: Number(row.lease_attempt),
    };
  }

  private validateSettlementLeaseInput(
    operationId: string,
    identity: string,
    durationMs: number,
  ): void {
    if (
      !operationId.trim() ||
      !identity.trim() ||
      !Number.isSafeInteger(durationMs) ||
      durationMs < 1 ||
      durationMs > 86400000
    ) {
      throw new RangeError('Invalid settlement lease parameters');
    }
  }

  public async updateSettlementJobStatus(_input: {
    operationId: string;
    status: SettlementJobRecord['status'];
  }): Promise<boolean> {
    throw new ConfigError('Settlement job status changes require a lease token');
  }

  public async recordReconciledRailPayment(input: {
    transactionId: string;
    operationId: string;
    jobId: string;
  }): Promise<ReconciledRailPaymentResult> {
    if (!input.transactionId.trim() || !input.operationId.trim() || !input.jobId.trim()) {
      throw new ConfigError('Reconciled rail payment identifiers must not be empty');
    }

    const payloadRef = `transaction:${input.transactionId}`;
    const createdAt = nowIso();

    if (this.sqlite) {
      const database = this.sqlite;
      const record = database.transaction((): ReconciledRailPaymentResult => {
        const transactionRow = database
          .prepare('SELECT * FROM interactive_transactions WHERE id = ? LIMIT 1')
          .get(input.transactionId) as Record<string, unknown> | null;
        if (!transactionRow) {
          return { outcome: 'conflict', reason: 'not_found', transaction: null };
        }

        const transaction = this.mapTransactionRow(transactionRow);
        const jobRow = database
          .prepare('SELECT * FROM settlement_jobs WHERE operation_id = ? LIMIT 1')
          .get(input.operationId) as Record<string, unknown> | null;

        if (transaction.status === 'pending_stellar') {
          if (jobRow && String(jobRow.payload_ref) === payloadRef) {
            return {
              outcome: 'replayed',
              transaction,
              job: this.mapSettlementJobRow(jobRow),
            };
          }
          return {
            outcome: 'conflict',
            reason: jobRow ? 'operation_reused' : 'status_mismatch',
            transaction,
          };
        }

        if (transaction.status !== 'pending_external') {
          return { outcome: 'conflict', reason: 'status_mismatch', transaction };
        }
        if (jobRow) {
          return {
            outcome: 'conflict',
            reason:
              String(jobRow.payload_ref) === payloadRef ? 'status_mismatch' : 'operation_reused',
            transaction,
          };
        }

        const updatedAt = nowIso();
        const update = database
          .prepare(
            "UPDATE interactive_transactions SET status = 'pending_stellar', updated_at = ? WHERE id = ? AND status = 'pending_external'",
          )
          .run(updatedAt, input.transactionId);
        if (update.changes !== 1) {
          const currentRow = database
            .prepare('SELECT * FROM interactive_transactions WHERE id = ? LIMIT 1')
            .get(input.transactionId) as Record<string, unknown> | null;
          return {
            outcome: 'conflict',
            reason: currentRow ? 'status_mismatch' : 'not_found',
            transaction: currentRow ? this.mapTransactionRow(currentRow) : null,
          };
        }

        database
          .prepare(
            "INSERT INTO settlement_jobs (id, operation_id, payload_ref, status, created_at, updated_at) VALUES (?, ?, ?, 'pending', ?, ?)",
          )
          .run(input.jobId, input.operationId, payloadRef, createdAt, createdAt);

        const updatedRow = database
          .prepare('SELECT * FROM interactive_transactions WHERE id = ? LIMIT 1')
          .get(input.transactionId) as Record<string, unknown> | null;
        const insertedJobRow = database
          .prepare('SELECT * FROM settlement_jobs WHERE operation_id = ? LIMIT 1')
          .get(input.operationId) as Record<string, unknown> | null;
        if (!updatedRow || !insertedJobRow) {
          throw new ConfigError('Reconciled rail payment was not persisted atomically');
        }

        return {
          outcome: 'enqueued',
          transaction: this.mapTransactionRow(updatedRow),
          job: this.mapSettlementJobRow(insertedJobRow),
        };
      });
      return record.immediate();
    }

    const Client = this.postgresClientConstructor;
    if (!Client) throw new ConfigError('PostgreSQL client is not connected');

    const postgres = new Client({ connectionString: this.url });
    return (async (): Promise<ReconciledRailPaymentResult> => {
      let transactionStarted = false;
      let operationError: unknown;
      try {
        await postgres.connect();
        await postgres.query(`SET search_path TO "${this.schema ?? 'public'}"`);
        await postgres.query('BEGIN');
        transactionStarted = true;

        const currentResponse = await postgres.query<Record<string, unknown>>(
          'SELECT * FROM interactive_transactions WHERE id = $1 LIMIT 1 FOR UPDATE',
          [input.transactionId],
        );
        const currentRow = currentResponse.rows[0];
        if (!currentRow) {
          await postgres.query('COMMIT');
          transactionStarted = false;
          return { outcome: 'conflict', reason: 'not_found', transaction: null };
        }
        const transaction = this.mapTransactionRow(currentRow);

        const existingJobResponse = await postgres.query<Record<string, unknown>>(
          'SELECT * FROM settlement_jobs WHERE operation_id = $1 LIMIT 1',
          [input.operationId],
        );
        const existingJob = existingJobResponse.rows[0];
        if (transaction.status === 'pending_stellar') {
          await postgres.query('COMMIT');
          transactionStarted = false;
          if (existingJob && String(existingJob.payload_ref) === payloadRef) {
            return {
              outcome: 'replayed',
              transaction,
              job: this.mapSettlementJobRow(existingJob),
            };
          }
          return {
            outcome: 'conflict',
            reason: existingJob ? 'operation_reused' : 'status_mismatch',
            transaction,
          };
        }

        if (transaction.status !== 'pending_external' || existingJob) {
          await postgres.query('COMMIT');
          transactionStarted = false;
          return {
            outcome: 'conflict',
            reason:
              transaction.status !== 'pending_external'
                ? 'status_mismatch'
                : existingJob && String(existingJob.payload_ref) !== payloadRef
                  ? 'operation_reused'
                  : 'status_mismatch',
            transaction,
          };
        }

        const updatedResponse = await postgres.query<Record<string, unknown>>(
          "UPDATE interactive_transactions SET status = 'pending_stellar', updated_at = $1 WHERE id = $2 AND status = 'pending_external' RETURNING *",
          [nowIso(), input.transactionId],
        );
        const updatedRow = updatedResponse.rows[0];
        if (!updatedRow) {
          const latestResponse = await postgres.query<Record<string, unknown>>(
            'SELECT * FROM interactive_transactions WHERE id = $1 LIMIT 1',
            [input.transactionId],
          );
          await postgres.query('COMMIT');
          transactionStarted = false;
          const latestRow = latestResponse.rows[0];
          return {
            outcome: 'conflict',
            reason: latestRow ? 'status_mismatch' : 'not_found',
            transaction: latestRow ? this.mapTransactionRow(latestRow) : null,
          };
        }

        const jobResponse = await postgres.query<Record<string, unknown>>(
          "INSERT INTO settlement_jobs (id, operation_id, payload_ref, status, created_at, updated_at) VALUES ($1, $2, $3, 'pending', $4, $4) ON CONFLICT(operation_id) DO NOTHING RETURNING *",
          [input.jobId, input.operationId, payloadRef, createdAt],
        );
        const jobRow = jobResponse.rows[0];
        if (!jobRow) {
          throw new ConfigError('Settlement operation was already recorded before its transition');
        }

        await postgres.query('COMMIT');
        transactionStarted = false;
        return {
          outcome: 'enqueued',
          transaction: this.mapTransactionRow(updatedRow),
          job: this.mapSettlementJobRow(jobRow),
        };
      } catch (error) {
        operationError = error;
        if (transactionStarted) {
          try {
            await postgres.query('ROLLBACK');
          } catch (rollbackError) {
            operationError = new AggregateError(
              [error, rollbackError],
              'Rail settlement rollback failed',
              {
                cause: error,
              },
            );
          }
        }
      }

      throw operationError;
    })().finally(async () => {
      await postgres.end();
    });
  }

  public async cleanupOldRecords(cutoffIso: string): Promise<void> {
    // Retention uses a strict cutoff: values exactly equal to the cutoff are retained,
    // while only entries strictly older than the cutoff are removed.
    if (this.sqlite) {
      this.sqlite.prepare('DELETE FROM auth_challenges WHERE expires_at < ?').run(cutoffIso);
      this.sqlite.prepare('DELETE FROM interactive_sessions WHERE expires_at < ?').run(cutoffIso);
      this.sqlite.prepare('DELETE FROM idempotency_keys WHERE created_at < ?').run(cutoffIso);
      this.sqlite
        .prepare(
          "DELETE FROM webhook_events WHERE created_at < ? AND status IN ('processed', 'failed')",
        )
        .run(cutoffIso);
      this.sqlite
        .prepare(
          "DELETE FROM watcher_tasks WHERE created_at < ? AND status IN ('processed', 'failed')",
        )
        .run(cutoffIso);
      return;
    }

    await this.requirePostgres().query('DELETE FROM auth_challenges WHERE expires_at < $1', [
      cutoffIso,
    ]);
    await this.requirePostgres().query('DELETE FROM interactive_sessions WHERE expires_at < $1', [
      cutoffIso,
    ]);
    await this.requirePostgres().query('DELETE FROM idempotency_keys WHERE created_at < $1', [
      cutoffIso,
    ]);
    await this.requirePostgres().query(
      "DELETE FROM webhook_events WHERE created_at < $1 AND status IN ('processed', 'failed')",
      [cutoffIso],
    );
    await this.requirePostgres().query(
      "DELETE FROM watcher_tasks WHERE created_at < $1 AND status IN ('processed', 'failed')",
      [cutoffIso],
    );
  }

  private mapTransactionRow(row: Record<string, unknown>): InteractiveTransactionRecord {
    const status = String(row.status);
    if (!isTransactionStatus(status)) {
      throw new ConfigError(`Unsupported interactive transaction status: ${status}`);
    }

    return {
      id: String(row.id),
      account: String(row.account),
      kind: 'deposit',
      assetCode: String(row.asset_code),
      amount: String(row.amount),
      amountIn:
        row.amount_in === null || row.amount_in === undefined ? null : String(row.amount_in),
      amountOut:
        row.amount_out === null || row.amount_out === undefined ? null : String(row.amount_out),
      amountFee:
        row.amount_fee === null || row.amount_fee === undefined ? null : String(row.amount_fee),
      currency: row.currency === null || row.currency === undefined ? null : String(row.currency),
      railReference:
        row.rail_reference === null || row.rail_reference === undefined
          ? null
          : String(row.rail_reference),
      ...(row.rail_checkout_url == null ? {} : { railCheckoutUrl: String(row.rail_checkout_url) }),
      ...(row.rail_provider_reference == null
        ? {}
        : { railProviderReference: String(row.rail_provider_reference) }),
      stellarTransactionHash:
        row.stellar_transaction_hash === null || row.stellar_transaction_hash === undefined
          ? null
          : String(row.stellar_transaction_hash),
      stellarSignedXdr:
        row.stellar_signed_xdr === null || row.stellar_signed_xdr === undefined
          ? null
          : String(row.stellar_signed_xdr),
      status,
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updatedAt:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
  }

  private mapInteractiveSessionRow(row: Record<string, unknown>): InteractiveSessionRecord {
    return {
      id: String(row.id),
      account: String(row.account),
      transactionId: String(row.transaction_id),
      actions: parseJsonStringArray(row.actions, this.provider === 'sqlite'),
      consumedActions: parseJsonStringArray(row.consumed_actions, this.provider === 'sqlite'),
      expiresAt:
        row.expires_at instanceof Date ? row.expires_at.toISOString() : String(row.expires_at),
      revokedAt:
        row.revoked_at === null || row.revoked_at === undefined
          ? null
          : row.revoked_at instanceof Date
            ? row.revoked_at.toISOString()
            : String(row.revoked_at),
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
    };
  }

  private mapCustomerRow(row: Record<string, unknown>): Customer {
    const kycValue = row.kyc_data;
    const kycData =
      typeof kycValue === 'string'
        ? (JSON.parse(kycValue) as Customer['kyc_data'])
        : (kycValue as Customer['kyc_data'] | null);

    return {
      id: String(row.id),
      account_id: String(row.account_id),
      ...(row.email_address ? { email_address: String(row.email_address) } : {}),
      ...(row.phone_number ? { phone_number: String(row.phone_number) } : {}),
      created_at: Number(row.created_at),
      ...(kycData ? { kyc_data: kycData } : {}),
    };
  }

  private mapIdempotencyRow(row: Record<string, unknown>): IdempotencyRecord {
    return {
      id: String(row.id),
      scope: String(row.scope),
      idempotencyKey: String(row.idempotency_key),
      requestHash: String(row.request_hash),
      status: row.status === 'pending' ? 'pending' : 'completed',
      statusCode: Number(row.status_code),
      responseBody: String(row.response_body),
      createdAt: String(row.created_at),
    };
  }

  private mapWebhookRow(row: Record<string, unknown>): WebhookEventRecord {
    const payload = parseJsonObject(row.payload, this.provider === 'sqlite');
    const status = parsePersistedWebhookStatus(row.status);
    const recoveryResult =
      row.recovery_result == null
        ? null
        : parseRecoveredOperation(parseJsonObject(row.recovery_result, this.provider === 'sqlite'));
    if (row.recovery_result != null && recoveryResult === null)
      throw new MalformedPersistedDataError('Invalid persisted webhook recovery result');

    return {
      id: String(row.id),
      eventId: String(row.event_id),
      provider: String(row.provider),
      payload,
      status,
      ...(recoveryResult === null ? {} : { recoveryResult }),
      errorMessage: row.error_message ? String(row.error_message) : null,
      processedAt: row.processed_at ? String(row.processed_at) : null,
      createdAt: String(row.created_at),
      attemptId: row.attempt_id ? String(row.attempt_id) : null,
      attemptCount: row.attempt_number === undefined ? 0 : Number(row.attempt_number),
      leaseOwner: row.lease_owner ? String(row.lease_owner) : null,
      leaseExpiresAt: row.lease_expires_at ? String(row.lease_expires_at) : null,
      operationKey: row.operation_key
        ? String(row.operation_key)
        : `${String(row.provider)}:${String(row.event_id)}`,
    };
  }

  private mapWatcherRow(row: Record<string, unknown>): WatcherTaskRecord {
    const payload = parseJsonObject(row.payload, this.provider === 'sqlite');
    const status = parsePersistedTaskStatus(row.status);

    return {
      id: String(row.id),
      watcherName: String(row.watcher_name),
      payload,
      status,
      errorMessage: row.error_message ? String(row.error_message) : null,
      processedAt: row.processed_at ? String(row.processed_at) : null,
      createdAt: String(row.created_at),
    };
  }

  private mapSettlementJobRow(row: Record<string, unknown>): SettlementJobRecord {
    const status = String(row.status);
    if (!['pending', 'processing', 'completed', 'failed'].includes(status)) {
      throw new ConfigError(`Unsupported settlement job status: ${status}`);
    }
    return {
      id: String(row.id),
      operationId: String(row.operation_id),
      payloadRef: String(row.payload_ref),
      status: status as SettlementJobRecord['status'],
      ...(row.eligible_at
        ? {
            eligibleAt:
              row.eligible_at instanceof Date
                ? row.eligible_at.toISOString()
                : String(row.eligible_at),
          }
        : {}),
      createdAt:
        row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
      updatedAt:
        row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    };
  }

  private requirePostgres(): PostgresClient {
    if (!this.postgres) {
      throw new ConfigError('PostgreSQL client is not connected');
    }
    return this.postgres;
  }
}

async function loadSqliteDatabase(path: string): Promise<SqliteLike> {
  if (typeof Bun === 'undefined') {
    throw new ConfigError(
      'SQLite provider requires the Bun runtime and bun:sqlite. Select postgres when running under Node.js.',
    );
  }

  const moduleName = 'bun:sqlite';
  const sqliteModuleUnknown: unknown = await import(moduleName);
  const sqliteModule = sqliteModuleUnknown as {
    Database: new (path: string) => SqliteLike;
  };
  return new sqliteModule.Database(path);
}

export function createSqlDatabaseAdapter(
  databaseConfig: FrameworkConfig['database'],
  migrations: readonly SchemaMigration[] = [],
  diagnostics?: MigrationDiagnosticSink,
): DatabaseAdapter {
  if (String(databaseConfig.provider) === 'mysql') {
    throw new ConfigError('MySQL is not implemented in this MVP. Use postgres or sqlite.');
  }

  if (databaseConfig.provider === 'postgres') {
    const hasPgModule = Boolean((globalThis as Record<string, unknown>).process);
    if (!hasPgModule) {
      throw new ConfigError('PostgreSQL runtime is unavailable');
    }
  }

  return new SqlDatabaseAdapter(databaseConfig, migrations, diagnostics);
}

export function makeSqliteDbUrlForTests(): string {
  return `file:${join(tmpdir(), `anchor-kit-${randomUUID()}.sqlite`)}`;
}
