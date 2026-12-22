import type { SchemaMigrationContext } from '../../types/foundation.ts';

/** Install transactional audit capture for every status change. */
export async function installTransitionAudit({
  dialect,
  execute,
}: SchemaMigrationContext): Promise<void> {
  await execute(`CREATE TABLE IF NOT EXISTS transaction_transition_audit (
    event_id TEXT PRIMARY KEY, transaction_id TEXT NOT NULL, operation_id TEXT NOT NULL,
    old_status TEXT NOT NULL, new_status TEXT NOT NULL, reason TEXT NOT NULL, occurred_at TEXT NOT NULL
  )`);
  await execute(`CREATE TABLE IF NOT EXISTS transaction_transition_deliveries (
    event_id TEXT NOT NULL REFERENCES transaction_transition_audit(event_id),
    plugin_id TEXT NOT NULL, delivered_at TEXT NOT NULL, PRIMARY KEY (event_id, plugin_id)
  )`);
  if (dialect === 'sqlite') {
    await execute(`CREATE TRIGGER IF NOT EXISTS audit_transaction_status
      AFTER UPDATE OF status ON interactive_transactions WHEN OLD.status <> NEW.status
      BEGIN
        INSERT INTO transaction_transition_audit
          (event_id, transaction_id, operation_id, old_status, new_status, reason, occurred_at)
        VALUES (lower(hex(randomblob(16))), NEW.id, NEW.id, OLD.status, NEW.status,
          'status:' || NEW.status, NEW.updated_at);
      END`);
  } else {
    await execute(`CREATE OR REPLACE FUNCTION audit_transaction_status_change() RETURNS trigger
      LANGUAGE plpgsql AS $$ BEGIN
        INSERT INTO transaction_transition_audit
          (event_id, transaction_id, operation_id, old_status, new_status, reason, occurred_at)
        VALUES (md5(random()::text || clock_timestamp()::text), NEW.id, NEW.id,
          OLD.status, NEW.status, 'status:' || NEW.status, NEW.updated_at::text);
        RETURN NEW;
      END; $$`);
    await execute(`CREATE TRIGGER audit_transaction_status AFTER UPDATE OF status ON interactive_transactions
      FOR EACH ROW WHEN (OLD.status IS DISTINCT FROM NEW.status)
      EXECUTE FUNCTION audit_transaction_status_change()`);
  }
}
