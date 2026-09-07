/**
 * Correlation state (US-PPA-05/06, FSD §6.4) - the leg-wide accumulated
 * record every stage merges into, keyed by the transaction anchor
 * (transactionId/transferId - FSD §6.4.4), not by any one event's own
 * stage-local id.
 *
 * Field names are deliberately loose (`Record<string, unknown>`), not a
 * full ISO 20022 field-by-field model - that level of precision belongs to
 * the translation stage (Epic 7, not built yet), which is the only
 * consumer that needs it.
 */
export interface TransactionState {
  key: string;
  correlationId: string;
  quote?: Record<string, unknown>;
  quoteCallback?: Record<string, unknown>;
  fxQuote?: Record<string, unknown>;
  fxQuoteCallback?: Record<string, unknown>;
  fxTransfer?: Record<string, unknown>;
  createdAt: string;
  updatedAt: string;
}

/** The hash field a given event's cacheable data merges into - one field per event, so concurrent merges to different fields never conflict (FSD §6.4.5). */
export type MergeableField = 'quote' | 'quoteCallback' | 'fxQuote' | 'fxQuoteCallback' | 'fxTransfer';

/** What classification resolves for a given event, ahead of the actual cache merge. */
export interface CacheableClassification {
  field: MergeableField;
  data: Record<string, unknown>;
}
