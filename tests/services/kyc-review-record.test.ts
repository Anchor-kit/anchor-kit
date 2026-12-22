import { expect, it } from 'bun:test';
import { createKycReviewRecord } from '../../src/services/kyc-review-record.ts';

it('records a pending review and its decision without customer fields', () => {
  const source = {
    customerReference: 'customer-1',
    status: 'pending' as const,
    reason: 'manual review',
    name: 'private',
  };
  const pending = createKycReviewRecord(source);
  expect(pending).toEqual({
    customerReference: 'customer-1',
    status: 'pending',
    reason: 'manual review',
  });
  expect(
    createKycReviewRecord({ ...pending, status: 'approved', reason: 'review complete' }).status,
  ).toBe('approved');
});
