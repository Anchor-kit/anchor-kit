/**
 * Anchor-Kit SDK
 * A developer-friendly SDK for implementing Stellar anchor services
 *
 * @see https://github.com/0xNgoo/anchor-kit
 */

export * from './types';

export { AnchorInstance, createAnchor, makeSqliteDbUrlForTests } from './core/factory';
export { createSqlDatabaseAdapter } from './runtime/database/sql-database-adapter.ts';
export { claimSettlementJobWithTrace } from './services/settlement-lease-trace.ts';
export type { CreateAnchorOptions } from './core/factory';
export * from './core/errors';
export { assessDistributionBalance } from './runtime/settlement/distribution-balance.ts';
export type { DistributionBalance } from './runtime/settlement/distribution-balance.ts';
export { HorizonNetworkClient } from './services/horizon-network-client.ts';
export { LocalKeypairSigner } from './services/stellar-signer.ts';
export { serializeRefunds } from './services/refund-serialization.ts';
export type { RefundOperation, Sep24Refunds } from './services/refund-serialization.ts';
export { paystackSubunits, validatePaystackReference } from './services/paystack-inputs.ts';
export { getPaystackTestStatus } from './services/paystack-status.ts';
export { measurePaystackStatus } from './services/paystack-status-metrics.ts';
export type { ProviderLookupOutcome } from './services/paystack-status-metrics.ts';
export {
  PaystackWebhookAdapter,
  verifyPaystackWebhook,
} from './services/paystack-webhook-adapter.ts';
export type { PaystackWebhookOptions } from './services/paystack-webhook-adapter.ts';
export { emitTransactionTrace } from './services/transaction-trace.ts';
export type {
  MigrationDiagnostic,
  MigrationDiagnosticSink,
} from './services/migration-diagnostics.ts';
export type { TransactionTraceEvent, TransactionTraceSink } from './services/transaction-trace.ts';
export { signedSettlementHash } from './services/settlement-identity.ts';
export {
  recoverPersistedStellarSubmission,
  recoverStellarSubmission,
} from './services/stellar-submission-recovery.ts';
export type {
  PersistedStellarSubmissionRecoveryResult,
  StellarSubmissionRecoveryResult,
} from './services/stellar-submission-recovery.ts';
export { SettlementWorker } from './runtime/settlement/settlement-worker.ts';
export type { SettlementWorkerOptions } from './runtime/settlement/settlement-worker.ts';
export { checkSettlementFeeBudget } from './services/settlement-fee-budget.ts';
export type { SettlementFeeBudget } from './services/settlement-fee-budget.ts';
export { createKycReviewRecord } from './services/kyc-review-record.ts';
export type { KycReviewRecord } from './services/kyc-review-record.ts';
export { interactiveSessionState } from './services/interactive-session-state.ts';
export type { InteractiveSessionState } from './services/interactive-session-state.ts';
export {
  initiateRailPayment,
  RailPaymentInitiationError,
} from './services/rail-payment-initiation.ts';
export type { StellarTransactionSigner } from './services/stellar-signer.ts';
export * as utils from './utils';
export {
  AssetSchema,
  DatabaseUrlSchema,
  SecurityConfigSchema,
  ValidationUtils,
  AnchorKitConfigSchema,
  StellarUtils,
} from './utils';
export type { Memo, PaymentParams, SettlementPaymentParams } from './utils';
export type {
  AuthChallengeRecord,
  AccountSigner,
  AccountSignerConfiguration,
  AccountLookupProvider,
  AccountLookupResult,
  StellarAccountState,
  StellarNetworkClient,
  StellarNetworkResult,
  StellarTransactionState,
  ConfirmSettlementResult,
  DatabaseAdapter,
  IdempotencyRecord,
  InteractiveTransactionRecord,
  TransactionTransitionAudit,
  InteractiveTransactionIdentifier,
  TransactionHistoryQuery,
  KycVerificationProvider,
  PaymentRailAdapter,
  RefundRecord,
  QueueJob,
  QueueJobErrorClassification,
  QueueJobFailure,
  QueueJobRetryOptions,
  QueueDrainStatus,
  QueueAdapter,
  ReconciledRailPaymentResult,
  Sep10AccountLookup,
  Sep10AccountSigners,
  SettlementJobRecord,
  SettlementJobLease,
  SettlementLeaseAdapter,
  StellarSequenceLease,
  StellarSequenceLeaseAdapter,
  Watcher,
  WebhookEventRecord,
  WebhookProcessor,
  WatcherTaskRecord,
  TransactionTransitionResult,
} from './runtime/interfaces.ts';
export { MockKycVerificationProvider } from './runtime/kyc/mock-provider.ts';
export {
  classifyQueueJobError,
  PermanentJobError,
  RetryableJobError,
} from './runtime/queue/in-memory-queue.ts';
export type { ExpressLikeMiddleware } from './runtime/http/express-router.ts';

export { assessIssuedAssetRecipient } from './runtime/settlement/recipient-readiness.ts';
export type {
  RecipientReadiness,
  RecipientSnapshot,
} from './runtime/settlement/recipient-readiness.ts';
export { matchRailEvent } from './runtime/settlement/match-rail-event.ts';
export type { RailMatchResult } from './runtime/settlement/match-rail-event.ts';
export { AnchorClient, AnchorClientError, AnchorWalletSession } from './client/anchor-client.ts';
export type {
  AnchorClientOptions,
  AuthChallenge,
  AuthToken,
  DepositRequest,
  InteractiveResponse,
  Sep10WalletSigner,
  TransactionResponse,
} from './client/anchor-client.ts';

export { createInteractiveInitiationResponse } from './core/sep24/interactive-response.ts';
export type { InteractiveInitiationResponse } from './core/sep24/interactive-response.ts';
export { getReadinessDiagnostic } from './services/readiness-diagnostics.ts';
export type { ReadinessCause } from './services/readiness-diagnostics.ts';
