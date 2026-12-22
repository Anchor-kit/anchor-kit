import type { DatabaseAdapter } from '../runtime/interfaces.ts';
import type { AnchorPlugin } from '../types/plugin.ts';

/** Deliver committed events. Hooks must deduplicate by eventId after a crash. */
export async function dispatchTransactionTransitions(
  database: DatabaseAdapter,
  plugins: Iterable<AnchorPlugin>,
): Promise<void> {
  if (
    !database.listUndeliveredTransactionTransitions ||
    !database.markTransactionTransitionDelivered
  )
    return;
  for (const plugin of plugins) {
    const hook = plugin.hooks?.onTransactionStatusChange;
    if (!hook) continue;
    const events = await database.listUndeliveredTransactionTransitions(plugin.id, 100);
    for (const event of events) {
      const transaction = await database.getInteractiveTransactionById(event.transactionId);
      if (!transaction) break;
      try {
        await hook(
          { ...transaction, status: event.newStatus },
          event.oldStatus,
          event.newStatus,
          event,
        );
        await database.markTransactionTransitionDelivered(event.eventId, plugin.id);
      } catch {
        // Leave the event pending for the next dispatch.
        console.error(`Transaction transition hook failed for plugin "${plugin.id}"`);
        break;
      }
    }
  }
}
