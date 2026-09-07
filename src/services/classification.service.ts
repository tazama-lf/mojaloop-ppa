import type { CacheableClassification } from '../interfaces/correlation.js';
import { EventType, MsgType, type EventEnvelope } from '../interfaces/event-envelope.js';
import { IsoMessageType, type TriggerClassification } from '../interfaces/classification.js';

/**
 * Trigger classification (US-PPA-05, partial - trigger/isoMessageType slice
 * only). Source: FSD §6.4.1's classification table, reconciled against
 * PPA's actual envelope shape - the FSD's "final-state event
 * (fulfil/notification)" and "error callback" rows both collapse into
 * TRANSFER + callback here, since there is no separate notification
 * endpoint/eventType on the wire (confirmed by `cch-mla-user-stories.md`
 * US-MLA-06) and an error is carried on `envelope.error`, not a distinct
 * `msgType`.
 *
 * FXQUOTE/FXTRANSFER are enrichment/correlation-only (FSD §6.4.1) and never
 * trigger a message - US-PPA-04's idempotency check does not apply to them.
 */
const TRIGGER_ISO_MESSAGE_TYPE: Readonly<Partial<Record<EventType, Partial<Record<MsgType, IsoMessageType>>>>> = {
  [EventType.Quote]: {
    [MsgType.Request]: IsoMessageType.Pain001,
    [MsgType.Callback]: IsoMessageType.Pain013,
  },
  [EventType.Transfer]: {
    [MsgType.Request]: IsoMessageType.Pacs008,
    [MsgType.Callback]: IsoMessageType.Pacs002,
  },
};

export function classifyTrigger(envelope: Pick<EventEnvelope, 'eventType' | 'msgType'>): TriggerClassification {
  const isoMessageType = TRIGGER_ISO_MESSAGE_TYPE[envelope.eventType]?.[envelope.msgType];
  return isoMessageType === undefined ? null : { isoMessageType };
}

/** Reads a dot-path out of an unknown-shaped object, returning the value only if it's a non-empty string. */
function readStringPath(source: unknown, path: readonly string[]): string | undefined {
  let current: unknown = source;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return typeof current === 'string' && current !== '' ? current : undefined;
}

const END_TO_END_ID_PATH = ['CdtTrfTxInf', 'PmtId', 'EndToEndId'] as const;

/**
 * Resolves the correlation anchor (transactionId/transferId, FSD §6.4.4)
 * directly from the envelope, where it's present. Confirmed field-by-field
 * against a real DRPP corridor capture (`DRPP_Kafka_E2E_Pack`), not just the
 * FSD's prose:
 *
 *  - TRANSFER (request AND callback): `envelope.id` IS the anchor already -
 *    MLA populates `id` as `transferId` for this eventType, and transferId
 *    is the anchor by definition (FSD §6.4.4). No body access needed.
 *  - QUOTE request, FXQUOTE (both legs), FXTRANSFER request: the anchor is
 *    at `body.CdtTrfTxInf.PmtId.EndToEndId`, confirmed present on all of
 *    these in the real capture.
 *  - QUOTE callback, FXTRANSFER callback: neither carries the anchor
 *    anywhere in its own body (confirmed empirically - QUOTE callback has
 *    only its own `quoteId`; FXTRANSFER callback has no `PmtId` block at
 *    all, only `conversionId`, confirmed equal to `commitRequestId` i.e.
 *    `envelope.id` for this eventType). Both resolve through
 *    `correlation.service.ts`'s id-map side lookup instead - this function
 *    returns `undefined` for both, not a wrong answer.
 */
export function extractDirectAnchor(envelope: Pick<EventEnvelope, 'eventType' | 'msgType' | 'id' | 'body'>): string | undefined {
  switch (envelope.eventType) {
    case EventType.Transfer:
      return envelope.id;
    case EventType.Quote:
      return envelope.msgType === MsgType.Request ? readStringPath(envelope.body, END_TO_END_ID_PATH) : undefined;
    case EventType.FxQuote:
      return readStringPath(envelope.body, END_TO_END_ID_PATH);
    case EventType.FxTransfer:
      return envelope.msgType === MsgType.Request ? readStringPath(envelope.body, END_TO_END_ID_PATH) : undefined;
  }
}

/**
 * Cacheable-content classification (US-PPA-05's second, independent axis -
 * separate from `classifyTrigger`). Source: the story's own classification
 * table. TRANSFER rows are deliberately absent - the table gives them no
 * "also cached (...)" annotation (they read the accumulated cache, they
 * don't contribute new fields to it at this stage); `null` here means "this
 * event still touches/refreshes the correlation entry, it just has no named
 * field to merge."
 */
export function classifyCacheable(envelope: Pick<EventEnvelope, 'eventType' | 'msgType' | 'body'>): CacheableClassification | null {
  switch (envelope.eventType) {
    case EventType.Quote:
      return envelope.msgType === MsgType.Request
        ? { field: 'quote', data: envelope.body }
        : { field: 'quoteCallback', data: envelope.body };
    case EventType.FxQuote:
      return envelope.msgType === MsgType.Request
        ? { field: 'fxQuote', data: envelope.body }
        : { field: 'fxQuoteCallback', data: envelope.body };
    case EventType.FxTransfer:
      return { field: 'fxTransfer', data: envelope.body };
    case EventType.Transfer:
      return null;
  }
}
