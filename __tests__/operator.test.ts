import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { FastifyInstance } from 'fastify';
import './helpers/ioredis-package-mock.js';
import './helpers/tms-mock.js';
import { mockPool } from './helpers/postgres-mock.js';
import type { EventEnvelope } from '../src/interfaces/event-envelope.js';

const { buildOperatorApp } = await import('../src/clients/operator.js');
const { initializeCacheClient } = await import('../src/clients/cache.js');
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

describe('operator (US-PPA-15: POST /dlq/:id/replay)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildOperatorApp();
    await initializeCacheClient();
  });

  beforeEach(async () => {
    await mockPool.query('DELETE FROM write_ahead');
    await mockPool.query('DELETE FROM audit_log');
  });

  afterAll(async () => {
    await app.close();
  });

  it('returns 404 for an id that does not exist', async () => {
    const res = await app.inject({ method: 'POST', url: '/dlq/nope/replay' });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toEqual({ outcome: 'notFound' });
  });

  it('returns 409 for an entry that is not a DLQ entry (still pending)', async () => {
    const envelope = baseEnvelope({ id: 'pending-1' });
    await writeAhead(envelope);

    const res = await app.inject({ method: 'POST', url: '/dlq/pending-1/replay' });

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
    await markWriteAheadFailed('fxquote-replay-1', { code: 'SWEEP_EXHAUSTED', description: 'was broken' });

    const res = await app.inject({ method: 'POST', url: '/dlq/fxquote-replay-1/replay' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'resumed' });
    const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['fxquote-replay-1']);
    expect(rows[0].status).toBe('completed');
  });

  it('replays a failed entry that fails again - 200 (the replay request itself succeeded), outcome failed, entry stays failed', async () => {
    // No transactionId in body - correlateEvent can never resolve an anchor for this QUOTE request, every replay fails identically.
    const envelope = baseEnvelope({ id: 'quote-unresolvable-1', body: {} });
    await writeAhead(envelope);
    await markWriteAheadFailed('quote-unresolvable-1', { code: 'ANCHOR_UNRESOLVED', description: 'no anchor' });

    const res = await app.inject({ method: 'POST', url: '/dlq/quote-unresolvable-1/replay' });

    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ outcome: 'failed' });
    const { rows } = await mockPool.query('SELECT status, error FROM write_ahead WHERE id = $1', ['quote-unresolvable-1']);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].error.code).toBe('ANCHOR_UNRESOLVED');
  });
});
