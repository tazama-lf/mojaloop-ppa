import { setTimeout as delay } from 'node:timers/promises';
import { getIdMap, mergeState, setIdMap, type IdMapNamespace } from '../clients/cache.js';
import { EventType, MsgType, type EventEnvelope } from '../interfaces/event-envelope.js';
import type { TransactionState } from '../interfaces/correlation.js';
import { loggerService } from '../logger.js';
import { classifyCacheable, extractDirectAnchor } from './classification.service.js';

/**
 * Request/prepare legs that establish an id-map their own callback later
 * depends on (US-PPA-05 addendum) - see `classification.service.ts`'s
 * `extractDirectAnchor` doc comment for why QUOTE callback and FXTRANSFER
 * callback can't resolve the anchor from their own body.
 */
const ID_MAP_NAMESPACE: Partial<Record<EventType, IdMapNamespace>> = {
  [EventType.Quote]: 'quote',
  [EventType.FxTransfer]: 'fxtransfer',
};

/**
 * Bounded retry for an id-map lookup: the callback can only resolve its
 * anchor via the mapping the request/prepare leg writes - if the callback
 * is processed before that write lands (a race, not the FSD's documented
 * "callback never arrives" case, the reverse of it), retry briefly rather
 * than fail immediately. Same bounded-window shape as the FSD's own
 * out-of-order-arrival handling (§6.4.8).
 */
const ANCHOR_LOOKUP_MAX_ATTEMPTS = 3;
const ANCHOR_LOOKUP_RETRY_DELAY_MS = 100;
const FIRST_ATTEMPT = 1;
const NEXT_ATTEMPT = 1;

/**
 * Sequential by nature: each attempt must observe the previous one's result
 * before deciding whether to retry, so there is nothing to parallelize here
 * - the awaits inside this loop are not the kind `no-await-in-loop` warns
 * about.
 */
async function resolveViaIdMap(namespace: IdMapNamespace, id: string): Promise<string | undefined> {
  for (let attempt = FIRST_ATTEMPT; attempt <= ANCHOR_LOOKUP_MAX_ATTEMPTS; attempt += NEXT_ATTEMPT) {
    // eslint-disable-next-line no-await-in-loop -- see function doc comment
    const anchor = await getIdMap(namespace, id);
    if (anchor !== undefined) return anchor;
    // eslint-disable-next-line no-await-in-loop -- see function doc comment
    if (attempt < ANCHOR_LOOKUP_MAX_ATTEMPTS) await delay(ANCHOR_LOOKUP_RETRY_DELAY_MS * attempt);
  }
  return undefined;
}

/**
 * Resolves the correlation anchor for an envelope, including the callback
 * cases that need an async id-map lookup rather than a direct body read
 * (QUOTE callback, FXTRANSFER callback - see `classification.service.ts`'s
 * `extractDirectAnchor`).
 */
export async function resolveAnchor(envelope: Pick<EventEnvelope, 'eventType' | 'msgType' | 'id' | 'body'>): Promise<string | undefined> {
  const direct = extractDirectAnchor(envelope);
  if (direct !== undefined) return direct;

  const namespace = ID_MAP_NAMESPACE[envelope.eventType];
  if (namespace !== undefined && envelope.msgType === MsgType.Callback) {
    return await resolveViaIdMap(namespace, envelope.id);
  }
  return undefined;
}

export type CorrelationOutcome = { merged: true; state: TransactionState } | { merged: false; reason: 'anchor-unresolved' };

/**
 * US-PPA-05/06: resolves the anchor, merges this event's cacheable data
 * into the shared transaction-state entry (unconditionally - every event
 * that reaches this step is cached, trigger or not), and, for QUOTE/
 * FXTRANSFER request legs specifically, establishes the id-map their own
 * callback will later depend on.
 */
export async function correlateEvent(envelope: EventEnvelope): Promise<CorrelationOutcome> {
  const anchor = await resolveAnchor(envelope);
  if (anchor === undefined) {
    loggerService.warn(
      `Could not resolve a correlation anchor for ${envelope.eventType}/${envelope.msgType} id=${envelope.id}`,
      'correlateEvent',
    );
    return { merged: false, reason: 'anchor-unresolved' };
  }

  const namespace = ID_MAP_NAMESPACE[envelope.eventType];
  if (namespace !== undefined && envelope.msgType === MsgType.Request) {
    await setIdMap(namespace, envelope.id, anchor);
  }

  const cacheable = classifyCacheable(envelope);
  const state = await mergeState(anchor, envelope.correlationId, cacheable?.field, cacheable?.data);
  return { merged: true, state };
}
