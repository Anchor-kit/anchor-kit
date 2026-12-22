export type KycRequirementDecision = 'missing' | 'pending' | 'approved' | 'rejected' | 'exempt';

export type KycDepositGateResult =
  | { allowed: true }
  | { allowed: false; decision: 'missing' | 'pending' | 'rejected' };

export type KycGateMetric = 'permitted' | 'pending' | 'blocked';

/** Evaluate each configured KYC requirement before a deposit becomes payment-ready. */
export function evaluateKycDepositGate(
  decisions: readonly KycRequirementDecision[],
  onMetric?: (outcome: KycGateMetric) => void,
): KycDepositGateResult {
  for (const decision of decisions) {
    if (decision === 'missing' || decision === 'pending' || decision === 'rejected') {
      try {
        onMetric?.(decision === 'pending' ? 'pending' : 'blocked');
      } catch {
        /* Metrics cannot affect the gate. */
      }
      return { allowed: false, decision };
    }
  }

  try {
    onMetric?.('permitted');
  } catch {
    /* Metrics cannot affect the gate. */
  }
  return { allowed: true };
}
