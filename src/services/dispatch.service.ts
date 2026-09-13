import { setTimeout as delay } from 'node:timers/promises';
import { clearState, mergeState } from '../clients/cache.js';
import { postToTms, type TmsSendOutcome } from '../clients/tms.js';
import { configuration } from '../config.js';
import { IsoMessageType } from '../interfaces/classification.js';
import type { TransactionState } from '../interfaces/correlation.js';
import type { EventEnvelope } from '../interfaces/event-envelope.js';
import type { Pacs008Message } from '../interfaces/translation.js';
import { isTmsCircuitOpen, recordTmsFailure, recordTmsSuccess } from './circuit-breaker.service.js';
import { claimTriggerOnce, releaseTriggerClaim } from './idempotency.service.js';
import { loggerService } from '../logger.js';
import { markWriteAheadFailed, resolveWriteAhead } from './write-ahead.service.js';

const sleep = async (ms: number): Promise<void> => {
  await delay(ms);
};

const FIRST_ATTEMPT = 1;
const NEXT_ATTEMPT = 1;
const EXPONENT_BASE = 2;
const JITTER_FACTOR = 0.5;

/** Exponential backoff (attempt 1 -> baseDelayMs, attempt 2 -> 2x, attempt 3 -> 4x, ...) plus up to 50% extra jitter. */
function backoffWithJitter(attempt: number): number {
  const exponential = configuration.tms.retry.baseDelayMs * EXPONENT_BASE ** (attempt - FIRST_ATTEMPT);
  return exponential + Math.random() * exponential * JITTER_FACTOR;
}

/** Injectable seams for the send path, so tests never touch a real network call or a real delay. */
export interface DispatchDeps {
  postToTmsFn?: typeof postToTms;
  sleepFn?: typeof sleep;
}

interface RetryContext {
  isoMessageType: IsoMessageType;
  message: unknown;
  deps: Required<DispatchDeps>;
  attempt: number;
}

/**
 * Retries a send up to `retry.maxAttempts` times on 5xx/timeout, with
 * exponential backoff + jitter between attempts (US-PPA-13 AC). A 4xx never
 * retries. Every 5xx/timeout attempt - not just final exhaustion - feeds the
 * circuit breaker: the AC counts "N consecutive TMS failures across
 * messages," i.e. individual failed attempts, not per-message exhaustion
 * events. Recursive rather than a loop - the project's lint rules forbid
 * `await` inside a `for`/`while` body, and each attempt genuinely depends on
 * the previous one's outcome (the backoff itself), so this isn't a
 * parallelizable `Promise.all` case.
 */
async function sendWithRetry(ctx: RetryContext): Promise<TmsSendOutcome> {
  const { isoMessageType, message, deps, attempt } = ctx;
  const outcome = await deps.postToTmsFn(isoMessageType, message);
  if (outcome.kind === 'success') {
    recordTmsSuccess();
    return outcome;
  }
  if (outcome.kind === 'client-error') return outcome; // no retry, breaker-neutral (AC)

  recordTmsFailure();
  if (attempt >= configuration.tms.retry.maxAttempts) return outcome;

  await deps.sleepFn(backoffWithJitter(attempt));
  return await sendWithRetry({ ...ctx, attempt: attempt + NEXT_ATTEMPT });
}

/**
 * US-PPA-13: claims idempotency immediately around the real send (see
 * `pipeline.service.ts`'s doc comment for why the claim belongs here, not
 * earlier), sends with retry, and applies every AC-specified side effect on
 * the outcome:
 *  - success: write pacs.008's `{InstrId, EndToEndId}` back for US-PPA-11
 *    (pacs.008 only); clear ValKey state as the leg's terminal message
 *    (pacs.002 only, FSD §6.4.4 - "not simply on pacs.008"); resolve the
 *    write-ahead entry.
 *  - 4xx: dead-letter, no retry, release the claim (a corrected resend must
 *    not be blocked as a false duplicate).
 *  - retries exhausted on 5xx/timeout: dead-letter, release the claim.
 *  - circuit breaker open: neither claims nor attempts - left `pending` for
 *    a later sweep, since the breaker governs whether *new* sends are
 *    attempted (AC), not a reason to dead-letter an otherwise-good message.
 */
export interface TmsPayload {
  isoMessageType: IsoMessageType;
  message: unknown;
}

export async function dispatchToTms(
  envelope: Pick<EventEnvelope, 'id' | 'correlationId'>,
  state: TransactionState,
  payload: TmsPayload,
  deps: DispatchDeps = {},
): Promise<void> {
  const { isoMessageType, message } = payload;
  const { postToTmsFn = postToTms, sleepFn = sleep } = deps;

  if (isTmsCircuitOpen()) {
    loggerService.warn(`${isoMessageType} for ${envelope.id} not sent - PPA->TMS circuit breaker is open`, 'dispatchToTms');
    return;
  }

  const claimed = await claimTriggerOnce(envelope.id, isoMessageType);
  if (!claimed) {
    // Already delivered (US-PPA-04 AC) - not re-sent, just resolved.
    await resolveWriteAhead(envelope.id);
    return;
  }

  const outcome = await sendWithRetry({ isoMessageType, message, deps: { postToTmsFn, sleepFn }, attempt: FIRST_ATTEMPT });

  if (outcome.kind === 'success') {
    if (isoMessageType === IsoMessageType.Pacs008) {
      const pmtId = (message as Pacs008Message).FIToFICstmrCdtTrf.CdtTrfTxInf.PmtId;
      await mergeState(state.key, envelope.correlationId, 'pacs008SentIds', { instrId: pmtId.InstrId, endToEndId: pmtId.EndToEndId });
    }
    if (isoMessageType === IsoMessageType.Pacs002) {
      await clearState(state.key);
    }
    await resolveWriteAhead(envelope.id);
    loggerService.log(`${isoMessageType} for ${envelope.id} sent to TMS`, 'dispatchToTms');
    return;
  }

  await releaseTriggerClaim(envelope.id, isoMessageType);
  const code = outcome.kind === 'client-error' ? 'TMS_CLIENT_ERROR' : 'TMS_DELIVERY_FAILED';
  await markWriteAheadFailed(envelope.id, { code, description: outcome.description }, isoMessageType);
}
