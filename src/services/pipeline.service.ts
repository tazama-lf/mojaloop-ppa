import { EventType, MsgType, type EventEnvelope } from '../interfaces/event-envelope.js';
import { IsoMessageType } from '../interfaces/classification.js';
import type { TransactionState } from '../interfaces/correlation.js';
import { classifyTrigger } from './classification.service.js';
import { correlateEvent } from './correlation.service.js';
import { discriminateTransfer } from './discrimination.service.js';
import { dispatchToTms } from './dispatch.service.js';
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
 * Composes US-PPA-05/06/07/08/09/10/11/12/13 into one real pipeline stage,
 * run after the write-ahead persist + ack (US-PPA-02) - fire-and-forget from
 * `router.ts`, and the startup sweep's `reprocess` hook (US-PPA-02 addendum)
 * for crash-orphaned entries. Both callers share this single implementation.
 *
 * Every terminal, non-error outcome below resolves the write-ahead entry
 * (`resolveWriteAhead`) rather than leaving it `pending` - the same
 * reasoning as `discrimination.service.ts`'s domestic-discard path: a
 * `pending` entry with nothing left to do would otherwise sit there until
 * the startup sweep eventually exhausts its retry budget and wrongly
 * dead-letters a perfectly successful outcome. A local-validation failure
 * (US-PPA-12) is a genuine, immediate dead-letter (`markWriteAheadFailed`)
 * rather than a retry candidate - a message that fails against the pinned
 * schema will fail identically on every retry, so leaving it `pending` for
 * the sweep to rediscover would only delay the inevitable, not fix
 * anything.
 *
 * US-PPA-04's `claimTriggerOnce` is claimed immediately around the real TMS
 * send (`dispatch.service.ts`'s `dispatchToTms`), not here - FSD §6.6 frames
 * it as a *sent-message* dedup set ("to avoid inserting duplicate
 * transaction history into Tazama's graph"), not a decided-to-process flag:
 * the claim must represent delivery, not intent. Claiming any earlier would
 * mean a crash between the claim and the send gets silently swallowed as a
 * false duplicate on the next retry.
 */
export async function processEnvelope(envelope: EventEnvelope): Promise<void> {
  const outcome = await correlateEvent(envelope);
  if (!outcome.merged) {
    await markWriteAheadFailed(
      envelope.id,
      { code: 'ANCHOR_UNRESOLVED', description: `Could not resolve a correlation anchor for ${envelope.eventType}/${envelope.msgType}` },
      classifyTrigger(envelope)?.isoMessageType,
    );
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

  // US-PPA-08/09/10/11 + US-PPA-12/13: map, pin, locally validate, then send
  // to TMS - one handler per {eventType, msgType} pair, looked up rather
  // than a chain of ifs (keeps this function's own branching budget for the
  // pipeline-level decisions, not the message-type dispatch). Each handler
  // owns its own terminal outcome (dead-letter on validation failure,
  // otherwise hand off to `dispatchToTms`) - nothing further happens here.
  const handler = resolveTranslationHandler(envelope);
  if (handler !== undefined) {
    await handler(envelope, outcome.state);
    return;
  }

  // Defensive only: `classifyTrigger` only ever returns non-null for the
  // four {eventType, msgType} combinations `resolveTranslationHandler`
  // covers, so this should be unreachable given today's classification -
  // kept as an honest safety net rather than assumed impossible.
  throw new Error(`No translation handler for ${envelope.eventType}/${envelope.msgType}`);
}

type TranslationHandler = (envelope: EventEnvelope, state: TransactionState) => Promise<void>;

/** Maps a trigger event's `{eventType, msgType}` to the one translation/validation/dispatch handler it needs - `undefined` for a combination none of US-PPA-08/09/10/11 covers. */
function resolveTranslationHandler(envelope: EventEnvelope): TranslationHandler | undefined {
  if (envelope.eventType === EventType.Quote && envelope.msgType === MsgType.Request) return handlePain001;
  if (envelope.eventType === EventType.Quote && envelope.msgType === MsgType.Callback) return handlePain013;
  if (envelope.eventType === EventType.Transfer && envelope.msgType === MsgType.Request) return handlePacs008;
  if (envelope.eventType === EventType.Transfer && envelope.msgType === MsgType.Callback) return handlePacs002;
  return undefined;
}

async function handlePain001(envelope: EventEnvelope, state: TransactionState): Promise<void> {
  const pin = await resolvePain001Pin(state.key, envelope.correlationId, state);
  const message = buildPain001(envelope, state, pin);
  const result = validatePain001(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, IsoMessageType.Pain001, result.errors ?? '');
    return;
  }
  await dispatchToTms(envelope, state, { isoMessageType: IsoMessageType.Pain001, message });
}

async function handlePain013(envelope: EventEnvelope, state: TransactionState): Promise<void> {
  const pin = await resolvePain013Pin(state.key, envelope.correlationId, state);
  const message = buildPain013(envelope, pin);
  const result = validatePain013(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, IsoMessageType.Pain013, result.errors ?? '');
    return;
  }
  await dispatchToTms(envelope, state, { isoMessageType: IsoMessageType.Pain013, message });
}

/** Also runs the R-35 field-completeness check (US-PPA-12 AC) once schema validation itself passes. */
async function handlePacs008(envelope: EventEnvelope, state: TransactionState): Promise<void> {
  const pin = await resolvePacs008Pin(state.key, envelope.correlationId, state);
  const message = buildPacs008(envelope, state, pin);
  const result = validatePacs008(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, IsoMessageType.Pacs008, result.errors ?? '');
    return;
  }
  const missingIdentityFields = checkPacs008Completeness(message);
  if (missingIdentityFields.length > NO_MISSING_FIELDS) {
    await deadLetterOnValidationFailure(
      envelope,
      IsoMessageType.Pacs008,
      `field-completeness check failed - empty: ${missingIdentityFields.join(', ')}`,
    );
    return;
  }
  await dispatchToTms(envelope, state, { isoMessageType: IsoMessageType.Pacs008, message });
}

async function handlePacs002(envelope: EventEnvelope, state: TransactionState): Promise<void> {
  const pin = await resolvePacs002Pin(state.key, envelope.correlationId, state);
  const message = buildPacs002(envelope, state, pin);
  const result = validatePacs002(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, IsoMessageType.Pacs002, result.errors ?? '');
    return;
  }
  await dispatchToTms(envelope, state, { isoMessageType: IsoMessageType.Pacs002, message });
}

/** US-PPA-12: a local-validation or field-completeness failure is a genuine, immediate dead-letter - see this file's doc comment for why. */
async function deadLetterOnValidationFailure(envelope: EventEnvelope, messageType: IsoMessageType, errors: string): Promise<void> {
  recordLocalValidationFailed(messageType);
  await markWriteAheadFailed(envelope.id, { code: 'LOCAL_VALIDATION_FAILED', description: errors }, messageType);
  loggerService.warn(`${messageType} for ${envelope.id} failed local validation - dead-lettered, not sent: ${errors}`, 'processEnvelope');
}
