import { EventType, type EventEnvelope } from '../interfaces/event-envelope.js';
import { classifyTrigger } from './classification.service.js';
import { correlateEvent } from './correlation.service.js';
import { discriminateTransfer } from './discrimination.service.js';
import { claimTriggerOnce } from './idempotency.service.js';
import { markWriteAheadFailed, resolveWriteAhead } from './write-ahead.service.js';

/**
 * Composes US-PPA-04/05/06/07 into one real pipeline stage, run after the
 * write-ahead persist + ack (US-PPA-02) - fire-and-forget from `router.ts`,
 * and the startup sweep's `reprocess` hook (US-PPA-02 addendum) for
 * crash-orphaned entries. Both callers share this single implementation.
 *
 * Every terminal, non-error outcome below resolves the write-ahead entry
 * (`resolveWriteAhead`) rather than leaving it `pending` - the same
 * reasoning as `discrimination.service.ts`'s domestic-discard path: a
 * `pending` entry with nothing left to do would otherwise sit there until
 * the startup sweep eventually exhausts its retry budget and wrongly
 * dead-letters a perfectly successful outcome.
 *
 * The one real gap: there is no translation/send-to-TMS stage yet (Epic 7).
 * An event that survives every check below (a genuine, non-duplicate,
 * cross-border/non-TRANSFER trigger) has nothing left to hand off to, so
 * this throws rather than silently marking it resolved - the caller (sweep
 * or fire-and-forget) is responsible for what happens next, and the sweep's
 * own bounded-retry-then-dead-letter logic already handles this honestly.
 */
export async function processEnvelope(envelope: EventEnvelope): Promise<void> {
  const outcome = await correlateEvent(envelope);
  if (!outcome.merged) {
    await markWriteAheadFailed(envelope.id, {
      code: 'ANCHOR_UNRESOLVED',
      description: `Could not resolve a correlation anchor for ${envelope.eventType}/${envelope.msgType}`,
    });
    return;
  }

  const trigger = classifyTrigger(envelope);
  if (trigger === null) {
    // Enrichment-only (FXQUOTE/FXTRANSFER): cached, nothing more to do (FSD §6.4.1's "merge, stop").
    await resolveWriteAhead(envelope.id);
    return;
  }

  const claimed = await claimTriggerOnce(envelope.id, trigger.isoMessageType);
  if (!claimed) {
    // Duplicate of an already-processed {id}:{isoMessageType} pair (US-PPA-04 AC): silently dropped.
    await resolveWriteAhead(envelope.id);
    return;
  }

  if (envelope.eventType === EventType.Transfer) {
    const result = await discriminateTransfer(outcome.state.key);
    if (result === 'domestic') return; // discriminateTransfer already resolved write-ahead and counted the discard.
  }

  // TODO(Epic 7): translate to Tazama's ISO 20022 message set and send to
  // TMS. Nothing further exists yet - left `pending`, not marked failed,
  // so the startup sweep's own bounded retry budget decides when this
  // converges to the DLQ, exactly as already tested for that mechanism.
  throw new Error('Epic 7 translation pipeline is not implemented yet');
}
