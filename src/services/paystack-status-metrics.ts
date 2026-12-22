import { getPaystackTestStatus } from './paystack-status.ts';

export type ProviderLookupOutcome = 'success' | 'failure' | 'timeout';

/** Measure a lookup without placing references or provider responses in labels. */
export async function measurePaystackStatus(
  input: Parameters<typeof getPaystackTestStatus>[0],
  options: Parameters<typeof getPaystackTestStatus>[1] & {
    now: () => number;
    observe: (durationMs: number, outcome: ProviderLookupOutcome) => void;
  },
) {
  const start = options.now();
  let outcome: ProviderLookupOutcome = 'failure';
  try {
    const result = await getPaystackTestStatus(input, options);
    outcome = 'success';
    return result;
  } catch (error) {
    if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
      outcome = 'timeout';
    }
    throw error;
  } finally {
    try {
      options.observe(Math.max(0, options.now() - start), outcome);
    } catch {
      // Metrics must not change the provider result.
    }
  }
}
