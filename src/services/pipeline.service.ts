import { EventType, MsgType, type EventEnvelope } from '../interfaces/event-envelope.js';
import { classifyTrigger } from './classification.service.js';
import { correlateEvent } from './correlation.service.js';
import { discriminateTransfer } from './discrimination.service.js';
import {
  buildPacs002,
  buildPacs008,
  buildPain001,
  buildPain013,
  resolvePacs002Pin,
  resolvePacs008Pin,
  resolvePain001Pin,
  resolvePain013Pin,
} from './translation.service.js';
import { markWriteAheadFailed, resolveWriteAhead } from './write-ahead.service.js';

/**
 * Composes US-PPA-05/06/07/08/09/10/11 into one real pipeline stage, run after the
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
 * US-PPA-04's `claimTriggerOnce` is deliberately NOT called from here. FSD
 * §6.6 frames it as a *sent-message* dedup set ("to avoid inserting
 * duplicate transaction history into Tazama's graph"), not a
 * decided-to-process flag - the claim must represent delivery, not intent.
 * Claiming this early would mean: PPA claims the pair, crashes before the
 * still-unbuilt translate+send step completes, and the startup sweep's
 * retry then finds the pair already claimed - indistinguishable from a real
 * duplicate - and silently resolves the entry as `completed` with no
 * message ever sent. The claim belongs immediately around the actual TMS
 * send (US-PPA-13): claim, send, and release the claim on a send failure so
 * a retry can still send. Until that exists, a genuine trigger has nothing
 * to hand off to, so this throws rather than silently marking it resolved -
 * the caller (sweep or fire-and-forget) is responsible for what happens
 * next, and the sweep's own bounded-retry-then-dead-letter logic already
 * handles this honestly.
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

  if (envelope.eventType === EventType.Transfer) {
    const result = await discriminateTransfer(outcome.state.key);
    if (result === 'domestic') return; // discriminateTransfer already resolved write-ahead and counted the discard.
  }

  // US-PPA-08/09/10: mapping + pin only, past this the wall is the same as
  // every other trigger - no local validation (US-PPA-12) or send
  // (US-PPA-13) exists yet, so this doesn't change the outcome, only
  // narrows what's left unbuilt. The post-send `transferId → {InstrId,
  // EndToEndId}` write US-PPA-11 needs (US-PPA-10 AC) is not done here for
  // the same reason - there is no real send to write "after" yet.
  if (envelope.eventType === EventType.Quote && envelope.msgType === MsgType.Request) {
    const pin = await resolvePain001Pin(outcome.state.key, envelope.correlationId, outcome.state);
    buildPain001(envelope, outcome.state, pin);
  }
  if (envelope.eventType === EventType.Quote && envelope.msgType === MsgType.Callback) {
    const pin = await resolvePain013Pin(outcome.state.key, envelope.correlationId, outcome.state);
    buildPain013(envelope, pin);
  }
  if (envelope.eventType === EventType.Transfer && envelope.msgType === MsgType.Request) {
    const pin = await resolvePacs008Pin(outcome.state.key, envelope.correlationId, outcome.state);
    buildPacs008(envelope, outcome.state, pin);
  }
  if (envelope.eventType === EventType.Transfer && envelope.msgType === MsgType.Callback) {
    const pin = await resolvePacs002Pin(outcome.state.key, envelope.correlationId, outcome.state);
    buildPacs002(envelope, outcome.state, pin);
  }

  // TODO(Epic 7 / US-PPA-13): locally validate (US-PPA-12), then claim
  // idempotency and send to TMS - the claim goes immediately around the
  // send, see the doc comment above. Nothing further exists yet - left
  // `pending`, not marked failed, so the startup sweep's own bounded retry
  // budget decides when this converges to the DLQ, exactly as already
  // tested for that mechanism.
  throw new Error('Epic 7 translation pipeline is not implemented yet');
}
