import type { KycRequirementDecision } from '../utils/kyc-deposit-gate.ts';

export interface KycReviewRecord {
  customerReference: string;
  status: Extract<KycRequirementDecision, 'pending' | 'approved' | 'rejected'>;
  reason: string;
}

/** Store only the reference and review decision. Keep KYC fields in customer storage. */
export function createKycReviewRecord(record: KycReviewRecord): KycReviewRecord {
  if (!record.customerReference.trim() || !record.reason.trim())
    throw new Error('Review reference and reason are required');
  return {
    customerReference: record.customerReference,
    status: record.status,
    reason: record.reason,
  };
}
