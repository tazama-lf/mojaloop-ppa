import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { FastifyInstance } from 'fastify';
import './helpers/ioredis-package-mock.js';
import './helpers/tms-mock.js';
import { mockPool } from './helpers/postgres-mock.js';
import type { EventEnvelope } from '../src/interfaces/event-envelope.js';

const { buildOperatorApp } = await import('../src/clients/operator.js');
const { initializeCacheClient, mergeState } = await import('../src/clients/cache.js');
const { configuration } = await import('../src/config.js');
const { recordTmsFailure, resetTmsCircuitBreaker } = await import('../src/services/circuit-breaker.service.js');
const { writeAhead, markWriteAheadFailed } = await import('../src/services/write-ahead.service.js');

const baseEnvelope = (overrides: Partial<EventEnvelope>): EventEnvelope => ({
  msgType: 'request' as EventEnvelope['msgType'],
  eventType: 'QUOTE' as EventEnvelope['eventType'],
  id: 'id-1',
  correlationId: 'corr-1',
  'fspiop-source': 'payerfsp',
  body: {},
  timestamp: new Date().toISOString(),
  ...overrides,
});

describe('operator (US-PPA-15: POST /dlq/:id/:msgType/replay)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildOperatorApp();
    await initializeCacheClient();
  });

  beforeEach(async () => {
    await mockPool.query('DELETE FROM write_ahead');
    await mockPool.query('DELETE FROM audit_log');
    resetTmsCircuitBreaker();
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 404 for an id/msgType that does not exist', async () => {
    const res = await app.inject({ method: 'POST', url: '/dlq/nope/request/replay' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ outcome: 'notFound' });
  });

  it('returns 409 for an entry that is not a DLQ entry (still pending)', async () => {
    const envelope = baseEnvelope({ id: 'pending-1' });
    await writeAhead(envelope);

    const res = await app.inject({ method: 'POST', url: '/dlq/pending-1/request/replay' });

    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual({ outcome: 'notFailed' });
  });

  it('replays a failed entry that reprocesses successfully - 200, resumed, resolved', async () => {
    // Enrichment-only (FXQUOTE) - correlateEvent resolves via determiningTransferId, classifyTrigger
    // returns null, processEnvelope just resolves the write-ahead entry (FSD §6.4.1's "merge, stop").
    const envelope = baseEnvelope({
      id: 'fxquote-replay-1',
      eventType: 'FXQUOTE' as EventEnvelope['eventType'],
      body: { conversionTerms: { determiningTransferId: 'anchor-replay-1' } },
    });
    await writeAhead(envelope);
    await markWriteAheadFailed('fxquote-replay-1', 'request', { code: 'SWEEP_EXHAUSTED', description: 'was broken' });

    const res = await app.inject({ method: 'POST', url: '/dlq/fxquote-replay-1/request/replay' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'resumed' });
    const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['fxquote-replay-1']);
    expect(rows[0].status).toBe('completed');
  });

  it('replays a failed entry that fails again - 200 (the replay request itself succeeded), outcome failed, entry stays failed', async () => {
    // No transactionId in body - correlateEvent can never resolve an anchor for this QUOTE request, every replay fails identically.
    const envelope = baseEnvelope({ id: 'quote-unresolvable-1', body: {} });
    await writeAhead(envelope);
    await markWriteAheadFailed('quote-unresolvable-1', 'request', { code: 'ANCHOR_UNRESOLVED', description: 'no anchor' });

    const res = await app.inject({ method: 'POST', url: '/dlq/quote-unresolvable-1/request/replay' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'failed' });
    const { rows } = await mockPool.query('SELECT status, error FROM write_ahead WHERE id = $1', ['quote-unresolvable-1']);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].error.code).toBe('ANCHOR_UNRESOLVED');
  });

  it('returns 503 deferred when the replay reaches a PPA->TMS circuit breaker that is open - entry left failed, not re-marked', async () => {
    const anchor = 'transfer-deferred-1';
    // Cross-border classification (US-PPA-07) + a resolvable pacs.008 identifier mapping (US-PPA-16),
    // so the real processEnvelope this route runs gets all the way to dispatchToTms rather than
    // dead-lettering earlier for an unrelated reason.
    await mergeState(anchor, 'corr-1', 'fxTransfer', { determiningTransferId: anchor });
    await mergeState(anchor, 'corr-1', 'pacs008SentIds', { instrId: 'i-1', endToEndId: 'e-1' });
    const envelope = baseEnvelope({
      id: anchor,
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      msgType: 'callback' as EventEnvelope['msgType'],
      body: { transferState: 'COMMITTED', completedTimestamp: new Date().toISOString() },
    });
    await writeAhead(envelope);
    await markWriteAheadFailed(anchor, 'callback', { code: 'X', description: 'was broken' });

    const { failureThreshold } = configuration.tms.circuitBreaker;
    for (let i = 0; i < failureThreshold; i += 1) recordTmsFailure();

    const res = await app.inject({ method: 'POST', url: `/dlq/${anchor}/callback/replay` });

    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ outcome: 'deferred' });
    const { rows } = await mockPool.query('SELECT status, error FROM write_ahead WHERE id = $1', [anchor]);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].error.code).toBe('X'); // untouched, not overwritten with REPLAY_FAILED
  });

  it('replays only the addressed msgType - the other leg for the same id is untouched', async () => {
    const anchor = 'quote-both-legs-1';
    const request = baseEnvelope({ id: anchor, msgType: 'request' as EventEnvelope['msgType'], body: {} });
    const callback = baseEnvelope({ id: anchor, msgType: 'callback' as EventEnvelope['msgType'], body: {} });
    await writeAhead(request);
    await writeAhead(callback);
    await markWriteAheadFailed(anchor, 'request', { code: 'ANCHOR_UNRESOLVED', description: 'x' });
    await markWriteAheadFailed(anchor, 'callback', { code: 'ANCHOR_UNRESOLVED', description: 'y' });

    const res = await app.inject({ method: 'POST', url: `/dlq/${anchor}/request/replay` });

    expect(res.statusCode).toBe(200);
    const { rows } = await mockPool.query('SELECT msg_type, error FROM write_ahead WHERE id = $1 ORDER BY msg_type', [anchor]);
    expect(rows).toHaveLength(2);
    // Both legs still fail identically (same unresolvable anchor), but the callback row's own
    // error was never touched by replaying the request row - confirms they're genuinely independent.
    expect(rows.find((r: { msg_type: string }) => r.msg_type === 'callback').error.description).toBe('y');
  });
});
