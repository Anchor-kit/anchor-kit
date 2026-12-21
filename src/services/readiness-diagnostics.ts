import type { DatabaseAdapter } from '../runtime/interfaces.ts';

export type ReadinessCause =
  | 'ready'
  | 'lifecycle'
  | 'probe_unavailable'
  | 'probe_failed'
  | 'probe_timeout';
type ReadinessDatabase = Pick<DatabaseAdapter, 'checkReadiness'>;
const probes = new WeakMap<ReadinessDatabase, Promise<ReadinessCause>>();

/** Return a bounded host diagnostic without exposing database errors. */
export async function getReadinessDiagnostic(
  database: ReadinessDatabase,
  isReady: () => boolean,
  timeoutMs = 1000,
): Promise<ReadinessCause> {
  if (!isReady()) return 'lifecycle';
  if (!database.checkReadiness) return 'probe_unavailable';
  let probe = probes.get(database);
  if (!probe) {
    probe = Promise.resolve()
      .then(() => database.checkReadiness!())
      .then(
        () => 'ready' as const,
        () => 'probe_failed' as const,
      );
    probes.set(database, probe);
    void probe.then(() => {
      if (probes.get(database) === probe) probes.delete(database);
    });
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      probe,
      new Promise<ReadinessCause>((resolve) => {
        timer = setTimeout(() => resolve('probe_timeout'), timeoutMs);
      }),
    ]);
    return isReady() ? result : 'lifecycle';
  } finally {
    if (timer) clearTimeout(timer);
  }
}
