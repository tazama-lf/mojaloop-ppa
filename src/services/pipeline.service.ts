import { EventType, MsgType, type EventEnvelope } from '../interfaces/event-envelope.js';
import type { TransactionState } from '../interfaces/correlation.js';
import { classifyTrigger } from './classification.service.js';
import { correlateEvent } from './correlation.service.js';
import { discriminateTransfer } from './discrimination.service.js';
import { recordLocalValidationFailed } from './metrics.service.js';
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
import { checkPacs008Completeness, validatePacs002, validatePacs008, validatePain001, validatePain013 } from './validation.service.js';
import { markWriteAheadFailed, resolveWriteAhead } from './write-ahead.service.js';
import { loggerService } from '../logger.js';

const NO_MISSING_FIELDS = 0;

/**
 * Composes US-PPA-05/06/07/08/09/10/11/12 into one real pipeline stage, run
 * after the write-ahead persist + ack (US-PPA-02) - fire-and-forget from
 * `router.ts`, and the startup sweep's `reprocess` hook (US-PPA-02 addendum)
 * for crash-orphaned entries. Both callers share this single implementation.
 *
 * Every terminal, non-error outcome below resolves the write-ahead entry
 * (`resolveWriteAhead`) rather than leaving it `pending` - the same
 * reasoning as `discrimination.service.ts`'s domestic-discard path: a
 * `pending` entry with nothing left to do would otherwise sit there until
 * the startup sweep eventually exhausts its retry budget and wrongly
 * dead-letters a perfectly successful outcome. A local-validation failure
 * (US-PPA-12) is the one outcome below that's a genuine, immediate
 * dead-letter (`markWriteAheadFailed`) rather than a retry candidate - a
 * message that fails against the pinned schema will fail identically on
 * every retry, so leaving it `pending` for the sweep to rediscover would
 * only delay the inevitable, not fix anything.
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

  // US-PPA-08/09/10/11 + US-PPA-12: map, pin, then locally validate against
  // the pinned schema before anything is allowed to reach the still-unbuilt
  // send step (US-PPA-13). One handler per {eventType, msgType} pair, looked
  // up rather than a chain of ifs (keeps this function's own branching
  // budget for the pipeline-level decisions, not the message-type dispatch).
  // Each handler returns `false` (already dead-lettered) or `true`
  // (continue). The post-send `transferId → {InstrId, EndToEndId}` write
  // US-PPA-11 needs (US-PPA-10 AC) is not done here for the same reason -
  // there is no real send to write "after" yet.
  const handler = resolveTranslationHandler(envelope);
  if (handler !== undefined && !(await handler(envelope, outcome.state))) return;

  // TODO(US-PPA-13): claim idempotency and send to TMS - the claim goes
  // immediately around the send, see the doc comment above. Nothing further
  // exists yet - left `pending`, not marked failed, so the startup sweep's
  // own bounded retry budget decides when this converges to the DLQ,
  // exactly as already tested for that mechanism.
  throw new Error('Epic 7 translation pipeline is not implemented yet');
}

type TranslationHandler = (envelope: EventEnvelope, state: TransactionState) => Promise<boolean>;

/** Maps a trigger event's `{eventType, msgType}` to the one translation/validation handler it needs - `undefined` for a combination none of US-PPA-08/09/10/11 covers. */
function resolveTranslationHandler(envelope: EventEnvelope): TranslationHandler | undefined {
  if (envelope.eventType === EventType.Quote && envelope.msgType === MsgType.Request) return handlePain001;
  if (envelope.eventType === EventType.Quote && envelope.msgType === MsgType.Callback) return handlePain013;
  if (envelope.eventType === EventType.Transfer && envelope.msgType === MsgType.Request) return handlePacs008;
  if (envelope.eventType === EventType.Transfer && envelope.msgType === MsgType.Callback) return handlePacs002;
  return undefined;
}

async function handlePain001(envelope: EventEnvelope, state: TransactionState): Promise<boolean> {
  const pin = await resolvePain001Pin(state.key, envelope.correlationId, state);
  const message = buildPain001(envelope, state, pin);
  const result = validatePain001(message, envelope.id);
  if (result.valid) return true;
  await deadLetterOnValidationFailure(envelope, 'pain.001.001.11', result.errors ?? '');
  return false;
}

async function handlePain013(envelope: EventEnvelope, state: TransactionState): Promise<boolean> {
  const pin = await resolvePain013Pin(state.key, envelope.correlationId, state);
  const message = buildPain013(envelope, pin);
  const result = validatePain013(message, envelope.id);
  if (result.valid) return true;
  await deadLetterOnValidationFailure(envelope, 'pain.013.001.09', result.errors ?? '');
  return false;
}

/** Also runs the R-35 field-completeness check (US-PPA-12 AC) once schema validation itself passes. */
async function handlePacs008(envelope: EventEnvelope, state: TransactionState): Promise<boolean> {
  const pin = await resolvePacs008Pin(state.key, envelope.correlationId, state);
  const message = buildPacs008(envelope, state, pin);
  const result = validatePacs008(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, 'pacs.008.001.10', result.errors ?? '');
    return false;
  }
  const missingIdentityFields = checkPacs008Completeness(message);
  if (missingIdentityFields.length > NO_MISSING_FIELDS) {
    await deadLetterOnValidationFailure(
      envelope,
      'pacs.008.001.10',
      `field-completeness check failed - empty: ${missingIdentityFields.join(', ')}`,
    );
    return false;
  }
  return true;
}

async function handlePacs002(envelope: EventEnvelope, state: TransactionState): Promise<boolean> {
  const pin = await resolvePacs002Pin(state.key, envelope.correlationId, state);
  const message = buildPacs002(envelope, state, pin);
  const result = validatePacs002(message, envelope.id);
  if (result.valid) return true;
  await deadLetterOnValidationFailure(envelope, 'pacs.002.001.12', result.errors ?? '');
  return false;
}

/** US-PPA-12: a local-validation or field-completeness failure is a genuine, immediate dead-letter - see this file's doc comment for why. */
async function deadLetterOnValidationFailure(envelope: EventEnvelope, messageType: string, errors: string): Promise<void> {
  recordLocalValidationFailed(messageType);
  await markWriteAheadFailed(envelope.id, { code: 'LOCAL_VALIDATION_FAILED', description: errors });
  loggerService.warn(`${messageType} for ${envelope.id} failed local validation - dead-lettered, not sent: ${errors}`, 'processEnvelope');
}
