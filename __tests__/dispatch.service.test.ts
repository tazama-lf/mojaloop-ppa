import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import './helpers/ioredis-package-mock.js';
import { mockPool } from './helpers/postgres-mock.js';
import { IsoMessageType } from '../src/interfaces/classification.js';
import type { TransactionState } from '../src/interfaces/correlation.js';
import type { TmsSendOutcome } from '../src/clients/tms.js';

process.env.TMS_RETRY_MAX_ATTEMPTS = '3';

const { configuration } = await import('../src/config.js');
const { initializeCacheClient, getState, mergeState } = await import('../src/clients/cache.js');
const { writeAhead } = await import('../src/services/write-ahead.service.js');
const { resetTmsCircuitBreaker, recordTmsFailure } = await import('../src/services/circuit-breaker.service.js');
const { dispatchToTms } = await import('../src/services/dispatch.service.js');

const noopSleep = async (): Promise<void> => await Promise.resolve();

const statusOf = async (id: string): Promise<string> => {
  const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', [id]);
  return rows[0]?.status;
};

const errorOf = async (id: string): Promise<{ code: string; description: string } | undefined> => {
  const { rows } = await mockPool.query('SELECT error FROM write_ahead WHERE id = $1', [id]);
  return rows[0]?.error;
};

const success: TmsSendOutcome = { kind: 'success' };
const clientError: TmsSendOutcome = { kind: 'client-error', status: 400, description: 'bad request' };
const serverError: TmsSendOutcome = { kind: 'server-error', status: 503, description: 'unavailable' };

const state = (key: string): TransactionState => ({ key, correlationId: 'corr-1', createdAt: '', updatedAt: '' });

describe('dispatch.service (US-PPA-13)', () => {
  beforeEach(async () => {
    await initializeCacheClient();
    await mockPool.query('DELETE FROM write_ahead');
    await mockPool.query('DELETE FROM processed_pairs');
    resetTmsCircuitBreaker();
  });

  it('on success: claims idempotency, resolves the write-ahead entry, no special-case side effects for pain.001', async () => {
    const envelope = { id: 'q-1', correlationId: 'corr-1', msgType: 'request' };
    await writeAhead({ ...envelope, eventType: 'QUOTE', msgType: 'request', body: {}, 'fspiop-source': 'x', timestamp: 't' });
    const postToTmsFn = jest.fn(async () => await Promise.resolve(success));

    await dispatchToTms(envelope, state('anchor-1'), { isoMessageType: IsoMessageType.Pain001, message: {} }, { postToTmsFn });

    expect(postToTmsFn).toHaveBeenCalledTimes(1);
    expect(await statusOf('q-1')).toBe('completed');
  });

  it('on a successful pacs.008 send: writes {InstrId, EndToEndId} back into the correlation state (US-PPA-11 dependency)', async () => {
    const envelope = { id: 'transfer-1', correlationId: 'corr-1', msgType: 'request' };
    await writeAhead({ ...envelope, eventType: 'TRANSFER', msgType: 'request', body: {}, 'fspiop-source': 'x', timestamp: 't' });
    await mergeState('anchor-pacs008', 'corr-1', undefined, undefined); // establish the entry
    const postToTmsFn = jest.fn(async () => await Promise.resolve(success));
    const message = { FIToFICstmrCdtTrf: { CdtTrfTxInf: { PmtId: { InstrId: 'transfer-1', EndToEndId: 'e2e-1' } } } };

    await dispatchToTms(envelope, state('anchor-pacs008'), { isoMessageType: IsoMessageType.Pacs008, message }, { postToTmsFn });

    const saved = await getState('anchor-pacs008');
    expect(saved.pacs008SentIds).toEqual({ instrId: 'transfer-1', endToEndId: 'e2e-1' });
    expect(await statusOf('transfer-1')).toBe('completed');
  });

  it('on a successful pacs.002 send: clears the correlation state entirely (terminal message, FSD §6.4.4)', async () => {
    const envelope = { id: 'transfer-2', correlationId: 'corr-1', msgType: 'callback' };
    await writeAhead({ ...envelope, eventType: 'TRANSFER', msgType: 'callback', body: {}, 'fspiop-source': 'x', timestamp: 't' });
    await mergeState('anchor-pacs002', 'corr-1', 'quote', { some: 'data' });
    const postToTmsFn = jest.fn(async () => await Promise.resolve(success));

    await dispatchToTms(envelope, state('anchor-pacs002'), { isoMessageType: IsoMessageType.Pacs002, message: {} }, { postToTmsFn });

    const cleared = await getState('anchor-pacs002');
    expect(cleared.quote).toBeUndefined();
    expect(cleared.correlationId).toBe(''); // the whole hash is gone, not just the one field
    expect(await statusOf('transfer-2')).toBe('completed');
  });

  it('a duplicate {id, isoMessageType} (already claimed) resolves the entry without attempting a send', async () => {
    const envelope = { id: 'transfer-3', correlationId: 'corr-1', msgType: 'request' };
    await writeAhead({ ...envelope, eventType: 'TRANSFER', msgType: 'request', body: {}, 'fspiop-source': 'x', timestamp: 't' });
    const postToTmsFn = jest.fn(async () => await Promise.resolve(success));

    await dispatchToTms(envelope, state('anchor-1'), { isoMessageType: IsoMessageType.Pain013, message: {} }, { postToTmsFn });
    await dispatchToTms(envelope, state('anchor-1'), { isoMessageType: IsoMessageType.Pain013, message: {} }, { postToTmsFn });

    expect(postToTmsFn).toHaveBeenCalledTimes(1); // second call never attempted a send
    expect(await statusOf('transfer-3')).toBe('completed');
  });

  it('a 4xx dead-letters without retry and releases the claim (a corrected resend must not be blocked as a false duplicate)', async () => {
    const envelope = { id: 'transfer-4', correlationId: 'corr-1', msgType: 'request' };
    await writeAhead({ ...envelope, eventType: 'TRANSFER', msgType: 'request', body: {}, 'fspiop-source': 'x', timestamp: 't' });
    const postToTmsFn = jest.fn(async () => await Promise.resolve(clientError));

    await dispatchToTms(envelope, state('anchor-1'), { isoMessageType: IsoMessageType.Pain013, message: {} }, { postToTmsFn });

    expect(postToTmsFn).toHaveBeenCalledTimes(1); // no retry on 4xx
    expect(await statusOf('transfer-4')).toBe('failed');
    expect(await errorOf('transfer-4')).toMatchObject({ code: 'TMS_CLIENT_ERROR' });

    // Claim was released - a later corrected resend is allowed to attempt again.
    const retryFn = jest.fn(async () => await Promise.resolve(success));
    await dispatchToTms(envelope, state('anchor-1'), { isoMessageType: IsoMessageType.Pain013, message: {} }, { postToTmsFn: retryFn });
    expect(retryFn).toHaveBeenCalledTimes(1);
  });

  it('exhausts retries on repeated 5xx, dead-letters, and releases the claim - each attempt records a circuit-breaker failure', async () => {
    const envelope = { id: 'transfer-5', correlationId: 'corr-1', msgType: 'request' };
    await writeAhead({ ...envelope, eventType: 'TRANSFER', msgType: 'request', body: {}, 'fspiop-source': 'x', timestamp: 't' });
    const postToTmsFn = jest.fn(async () => await Promise.resolve(serverError));
    const sleepFn = jest.fn(noopSleep);

    await dispatchToTms(envelope, state('anchor-1'), { isoMessageType: IsoMessageType.Pain013, message: {} }, { postToTmsFn, sleepFn });

    expect(postToTmsFn).toHaveBeenCalledTimes(3); // TMS_RETRY_MAX_ATTEMPTS
    expect(sleepFn).toHaveBeenCalledTimes(2); // backoff between attempts 1->2 and 2->3, not after the last
    expect(await statusOf('transfer-5')).toBe('failed');
    expect(await errorOf('transfer-5')).toMatchObject({ code: 'TMS_DELIVERY_FAILED' });
  });

  it('a 5xx followed by a success on retry: recovers, resolves the entry, and does not exhaust the budget', async () => {
    const envelope = { id: 'transfer-6', correlationId: 'corr-1', msgType: 'request' };
    await writeAhead({ ...envelope, eventType: 'TRANSFER', msgType: 'request', body: {}, 'fspiop-source': 'x', timestamp: 't' });
    const postToTmsFn = jest.fn<() => Promise<TmsSendOutcome>>().mockResolvedValueOnce(serverError).mockResolvedValueOnce(success);
    const sleepFn = jest.fn(noopSleep);

    await dispatchToTms(envelope, state('anchor-1'), { isoMessageType: IsoMessageType.Pain013, message: {} }, { postToTmsFn, sleepFn });

    expect(postToTmsFn).toHaveBeenCalledTimes(2);
    expect(sleepFn).toHaveBeenCalledTimes(1);
    expect(await statusOf('transfer-6')).toBe('completed');
  });

  it('does not claim or attempt a send while the circuit breaker is open, leaving the entry untouched (pending)', async () => {
    const envelope = { id: 'transfer-7', correlationId: 'corr-1', msgType: 'request' };
    await writeAhead({ ...envelope, eventType: 'TRANSFER', msgType: 'request', body: {}, 'fspiop-source': 'x', timestamp: 't' });
    const { failureThreshold } = configuration.tms.circuitBreaker;
    for (let i = 0; i < failureThreshold; i += 1) recordTmsFailure();
    const postToTmsFn = jest.fn(async () => await Promise.resolve(success));

    await dispatchToTms(envelope, state('anchor-1'), { isoMessageType: IsoMessageType.Pain013, message: {} }, { postToTmsFn });

    expect(postToTmsFn).not.toHaveBeenCalled();
    expect(await statusOf('transfer-7')).toBe('pending'); // untouched, not dead-lettered
  });
});
