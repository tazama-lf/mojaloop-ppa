import { setTimeout as delay } from 'node:timers/promises';
import { getState } from '../clients/cache.js';
import { configuration } from '../config.js';
import { EventType, MsgType, type EventEnvelope } from '../interfaces/event-envelope.js';
import { IsoMessageType } from '../interfaces/classification.js';
import type { TransactionState } from '../interfaces/correlation.js';
import { backoffWithJitter } from './backoff.js';
import { classifyTrigger } from './classification.service.js';
import { correlateEvent } from './correlation.service.js';
import { discriminateQuote, discriminateTransfer } from './discrimination.service.js';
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
import {
  checkPacs008Completeness,
  checkPain001Completeness,
  checkPain013Completeness,
  validatePacs002,
  validatePacs008,
  validatePain001,
  validatePain013,
} from './validation.service.js';
import { getParkedCorrelation } from './parked-correlation.service.js';
import { WriteAheadStatus } from '../interfaces/write-ahead.js';
import { getWriteAheadEntry, markWriteAheadFailed, resolveWriteAhead } from './write-ahead.service.js';
import { loggerService } from '../logger.js';

const NO_MISSING_FIELDS = 0;
const FIRST_ATTEMPT = 1;
const NEXT_ATTEMPT = 1;

/** Injectable seam so tests never wait through a real bounded hold (US-PPA-17). Real callers get the default. */
export interface ProcessEnvelopeDeps {
  sleepFn?: (ms: number) => Promise<void>;
}

const defaultSleep = async (ms: number): Promise<void> => {
  await delay(ms);
};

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
export async function processEnvelope(envelope: EventEnvelope, deps: ProcessEnvelopeDeps = {}): Promise<void> {
  const resolvedDeps: Required<ProcessEnvelopeDeps> = { sleepFn: deps.sleepFn ?? defaultSleep };
  const outcome = await correlateEvent(envelope);
  if (!outcome.merged) {
    await markWriteAheadFailed(
      envelope.id,
      envelope.msgType,
      { code: 'ANCHOR_UNRESOLVED', description: `Could not resolve a correlation anchor for ${envelope.eventType}/${envelope.msgType}` },
      classifyTrigger(envelope)?.isoMessageType,
    );
    return;
  }

  const trigger = classifyTrigger(envelope);
  if (trigger === null) {
    // Enrichment-only (FXQUOTE/FXTRANSFER): cached, nothing more to do (FSD §6.4.1's "merge, stop").
    await resolveWriteAhead(envelope.id, envelope.msgType);
    return;
  }

  if (envelope.eventType === EventType.Transfer) {
    const result = await discriminateTransfer(outcome.state.key, envelope.msgType);
    if (result === 'domestic') return; // discriminateTransfer already resolved write-ahead and counted the discard.
  }
  // FSD-owner-confirmed: a QUOTE with no FX leg can never build EqvtAmt (schema-required) - discard
  // before mapping rather than sending a fabricated rate (see discrimination.service.ts's discriminateQuote).
  if (envelope.eventType === EventType.Quote) {
    const result = await discriminateQuote(outcome.state.key, envelope.id, envelope.msgType);
    if (result === 'domestic') return; // discriminateQuote already resolved write-ahead and counted the discard.
  }

  // US-PPA-08/09/10/11 + US-PPA-12/13: map, pin, locally validate, then send
  // to TMS - one handler per {eventType, msgType} pair, looked up rather
  // than a chain of ifs (keeps this function's own branching budget for the
  // pipeline-level decisions, not the message-type dispatch). Each handler
  // owns its own terminal outcome (dead-letter on validation failure,
  // otherwise hand off to `dispatchToTms`) - nothing further happens here.
  const handler = resolveTranslationHandler(envelope);
  if (handler !== undefined) {
    await handler(envelope, outcome.state, resolvedDeps);
    return;
  }

  // Defensive only: `classifyTrigger` only ever returns non-null for the
  // four {eventType, msgType} combinations `resolveTranslationHandler`
  // covers, so this should be unreachable given today's classification -
  // kept as an honest safety net rather than assumed impossible.
  throw new Error(`No translation handler for ${envelope.eventType}/${envelope.msgType}`);
}

type TranslationHandler = (envelope: EventEnvelope, state: TransactionState, deps: Required<ProcessEnvelopeDeps>) => Promise<void>;

/** Maps a trigger event's `{eventType, msgType}` to the one translation/validation/dispatch handler it needs - `undefined` for a combination none of US-PPA-08/09/10/11 covers. */
function resolveTranslationHandler(envelope: EventEnvelope): TranslationHandler | undefined {
  if (envelope.eventType === EventType.Quote && envelope.msgType === MsgType.Request) return handlePain001;
  if (envelope.eventType === EventType.Quote && envelope.msgType === MsgType.Callback) return handlePain013;
  if (envelope.eventType === EventType.Transfer && envelope.msgType === MsgType.Request) return handlePacs008;
  if (envelope.eventType === EventType.Transfer && envelope.msgType === MsgType.Callback) return handlePacs002;
  return undefined;
}

async function handlePain001(envelope: EventEnvelope, state: TransactionState, _deps: Required<ProcessEnvelopeDeps>): Promise<void> {
  const pin = await resolvePain001Pin(state.key, envelope.correlationId, state);
  const message = buildPain001(envelope, state, pin);
  const result = validatePain001(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, IsoMessageType.Pain001, result.errors ?? '');
    return;
  }
  if (await deadLetterIfIncomplete(envelope, IsoMessageType.Pain001, checkPain001Completeness(message))) return;
  await dispatchToTms(envelope, state, { isoMessageType: IsoMessageType.Pain001, message });
}

async function handlePain013(envelope: EventEnvelope, state: TransactionState, _deps: Required<ProcessEnvelopeDeps>): Promise<void> {
  const pin = await resolvePain013Pin(state.key, envelope.correlationId, state);
  const message = buildPain013(envelope, state, pin);
  const result = validatePain013(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, IsoMessageType.Pain013, result.errors ?? '');
    return;
  }
  if (await deadLetterIfIncomplete(envelope, IsoMessageType.Pain013, checkPain013Completeness(message))) return;
  await dispatchToTms(envelope, state, { isoMessageType: IsoMessageType.Pain013, message });
}

/** Also runs the R-35 field-completeness check (US-PPA-12 AC) once schema validation itself passes. */
async function handlePacs008(envelope: EventEnvelope, state: TransactionState, deps: Required<ProcessEnvelopeDeps>): Promise<void> {
  const pin = await resolvePacs008Pin(state.key, envelope.correlationId, state, envelope);
  const message = buildPacs008(envelope, state, pin);
  const result = validatePacs008(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, IsoMessageType.Pacs008, result.errors ?? '');
    return;
  }
  if (await deadLetterIfIncomplete(envelope, IsoMessageType.Pacs008, checkPacs008Completeness(message))) return;
  await dispatchToTms(envelope, state, { isoMessageType: IsoMessageType.Pacs008, message });
  await reconcileHeldFulfil(state.key, deps);
}

/**
 * US-PPA-17: if this transfer's callback leg is already sitting `failed`
 * (dead-lettered while waiting for this exact prepare - `handlePacs002`'s
 * `resolveTransferStateWithHold`, below) and this prepare's own pacs.008
 * send just genuinely succeeded, replay the fulfil now rather than waiting
 * for an operator or a restart's sweep to notice - "the DLQ is not a
 * terminal record in this case" (AC).
 *
 * `write_ahead` is now keyed by `{id, msgType}` (found and fixed this
 * session - see `schemas/write-ahead.ts`), so the callback's own row is
 * simply looked up directly by `{anchor, 'callback'}` - no separate
 * synthetic-id parking mechanism needed anymore, and nothing here ever
 * deletes the row before reprocessing finishes: `processEnvelope` below
 * settles this exact row itself (`resolveWriteAhead`/`markWriteAheadFailed`
 * on `{anchor, 'callback'}`), so a crash mid-reconciliation leaves the row
 * exactly as durable as it already was - no window where the fulfil's
 * content exists nowhere.
 *
 * Success is read from the live cache's `pacs008SentIds` (set by
 * `dispatchToTms` only on a real success), not inferred from `dispatchToTms`
 * itself returning without throwing - see `write-ahead.service.ts`'s
 * `sweepOne` doc comment for why that inference is wrong.
 */
async function reconcileHeldFulfil(anchor: string, deps: Required<ProcessEnvelopeDeps>): Promise<void> {
  const heldFulfil = await getWriteAheadEntry(anchor, MsgType.Callback);
  if (heldFulfil?.status !== WriteAheadStatus.Failed) return;

  const state = await getState(anchor);
  if (state.pacs008SentIds === undefined) return; // this prepare's own send didn't actually succeed (yet)

  loggerService.log(`Prepare for ${anchor} succeeded - replaying its previously dead-lettered fulfil (US-PPA-17)`, 'reconcileHeldFulfil');
  await processEnvelope(heldFulfil.envelope, deps);
}

/**
 * US-PPA-16 AC + R-04 ("never synthesize a pacs.002"): the live correlation
 * state is a fresh, empty entry whenever this leg's ValKey key had already
 * expired (`mergeState`'s `HSETNX` recreates it on any touch, including
 * this callback's own) - `pacs008SentIds` being absent from `state` doesn't
 * distinguish "genuinely never sent" from "TTL lapsed after it was sent."
 * Before giving up, check whether `correlation-park.service.ts` parked the
 * real accumulated state ahead of that expiry; only if neither the live
 * cache nor the parked store has it does this return `undefined` - the
 * caller's signal to refuse the send entirely rather than build a pacs.002
 * with blank identifiers.
 */
async function resolveTransferState(state: TransactionState): Promise<TransactionState | undefined> {
  if (state.pacs008SentIds !== undefined) return state;
  return await getParkedCorrelation(state.key);
}

/**
 * US-PPA-17: the fulfil's own trigger event may simply have arrived before
 * PPA finished processing its transfer's prepare - a real, likely race
 * (async ack-then-process across replicas), not a remote edge case. Rather
 * than dead-lettering on the very first miss, bounded-retry the exact same
 * lookup `resolveTransferState` does, re-reading the live cache fresh each
 * attempt (the prepare may merge `pacs008SentIds` into it at any point
 * during this window). Reuses `configuration.tms.retry`'s numbers - "the
 * existing retry budget (§6.7), not a separate mechanism" (AC) - rather
 * than inventing a second set of attempt/backoff constants.
 */
async function resolveTransferStateWithHold(
  envelope: EventEnvelope,
  state: TransactionState,
  deps: Required<ProcessEnvelopeDeps>,
  attempt: number,
): Promise<TransactionState | undefined> {
  const resolved = await resolveTransferState(state);
  if (resolved !== undefined) return resolved;
  if (attempt >= configuration.tms.retry.maxAttempts) return undefined;

  await deps.sleepFn(backoffWithJitter(configuration.tms.retry.baseDelayMs, attempt));
  const refreshed = await getState(envelope.id); // envelope.id IS the anchor for TRANSFER - a fresh read, not the stale `state` this call started with
  return await resolveTransferStateWithHold(envelope, refreshed, deps, attempt + NEXT_ATTEMPT);
}

async function handlePacs002(envelope: EventEnvelope, state: TransactionState, deps: Required<ProcessEnvelopeDeps>): Promise<void> {
  const resolvedState = await resolveTransferStateWithHold(envelope, state, deps, FIRST_ATTEMPT);
  if (resolvedState === undefined) {
    const description = `No cached or parked pacs.008 identifier mapping found for transferId ${state.key} after ${configuration.tms.retry.maxAttempts} hold attempts - refusing to synthesize a pacs.002 (R-04)`;
    // US-PPA-17: this is the fulfil's own {id, msgType='callback'} row (write_ahead is keyed
    // composite - see schemas/write-ahead.ts) - a later-arriving prepare's own row never touches it,
    // so `reconcileHeldFulfil` can find and replay it directly without any separate parking step.
    await markWriteAheadFailed(envelope.id, envelope.msgType, { code: 'IDENTITY_UNRESOLVED', description }, IsoMessageType.Pacs002);
    loggerService.warn(
      `pacs.002 trigger for ${envelope.id} (transferId ${state.key}) has no resolvable pacs.008 identity anywhere - dead-lettered, not sent (R-04)`,
      'handlePacs002',
    );
    return;
  }

  const pin = await resolvePacs002Pin(resolvedState.key, envelope.correlationId, resolvedState, envelope);
  const message = buildPacs002(envelope, resolvedState, pin);
  const result = validatePacs002(message, envelope.id);
  if (!result.valid) {
    await deadLetterOnValidationFailure(envelope, IsoMessageType.Pacs002, result.errors ?? '');
    return;
  }
  await dispatchToTms(envelope, resolvedState, { isoMessageType: IsoMessageType.Pacs002, message });
}

/** R-35 (and its pain.001/pain.013 counterpart): dead-letters when any identity field came back empty. Returns whether it did, so the caller can stop. */
async function deadLetterIfIncomplete(envelope: EventEnvelope, messageType: IsoMessageType, missingFields: string[]): Promise<boolean> {
  if (missingFields.length === NO_MISSING_FIELDS) return false;
  await deadLetterOnValidationFailure(envelope, messageType, `field-completeness check failed - empty: ${missingFields.join(', ')}`);
  return true;
}

/** US-PPA-12: a local-validation or field-completeness failure is a genuine, immediate dead-letter - see this file's doc comment for why. */
async function deadLetterOnValidationFailure(envelope: EventEnvelope, messageType: IsoMessageType, errors: string): Promise<void> {
  recordLocalValidationFailed(messageType);
  await markWriteAheadFailed(envelope.id, envelope.msgType, { code: 'LOCAL_VALIDATION_FAILED', description: errors }, messageType);
  loggerService.warn(`${messageType} for ${envelope.id} failed local validation - dead-lettered, not sent: ${errors}`, 'processEnvelope');
}
