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
  /**
   * `GrpHdr.MsgId`/`CreDtTm` pinned at first assembly of pain.001 (US-PPA-08,
   * FSD §6.5.4) - reused verbatim on every retry of that same logical
   * message, never regenerated. One field per message type, mirroring how
   * `quote`/`fxQuote`/etc. are already one field per event type; later
   * translation stories (US-PPA-09/10/11) add their own analogous field
   * (`pain013Pin`, `pacs008Pin`, `pacs002Pin`) rather than sharing one.
   * Lives on the correlation entry rather than a separate store, reusing
   * its existing TTL/lifecycle (per the design decision for this story).
   */
  pain001Pin?: { msgId: string; creDtTm: string };
  /** Same as `pain001Pin`, for pain.013 (US-PPA-09). */
  pain013Pin?: { msgId: string; creDtTm: string };
  /** Same as `pain001Pin`, for pacs.008 (US-PPA-10). */
  pacs008Pin?: { msgId: string; creDtTm: string };
  /**
   * pacs.008's own `PmtId.{InstrId, EndToEndId}`, meant to be written back
   * into the correlation entry once the pacs.008 send succeeds (US-PPA-10
   * AC, consumed by US-PPA-11's `resolveOriginalIds`) - FSD §6.4.5. Not yet
   * written by anything in this codebase: there is no real send yet
   * (US-PPA-13) to succeed "after". Read-side support only for now; see
   * `translation.service.ts`'s `resolveOriginalIds` doc comment.
   */
  pacs008SentIds?: { instrId: string; endToEndId: string };
  /** Same as `pain001Pin`, for pacs.002 (US-PPA-11). */
  pacs002Pin?: { msgId: string; creDtTm: string };
  createdAt: string;
  updatedAt: string;
}

/** The hash field a given event's cacheable data merges into - one field per event, so concurrent merges to different fields never conflict (FSD §6.4.5). */
export type MergeableField =
  'quote' | 'quoteCallback' | 'fxQuote' | 'fxQuoteCallback' | 'fxTransfer' | 'pain001Pin' | 'pain013Pin' | 'pacs008Pin' | 'pacs002Pin';

/** What classification resolves for a given event, ahead of the actual cache merge. */
export interface CacheableClassification {
  field: MergeableField;
  data: Record<string, unknown>;
}
