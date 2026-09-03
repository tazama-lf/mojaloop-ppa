import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { FastifyInstance } from 'fastify';
import { mockRedis } from './helpers/cache-mock.js';
import { mockPool } from './helpers/postgres-mock.js';

const { buildApp } = await import('../src/clients/fastify.js');

describe('router', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
  });

  beforeEach(async () => {
    await mockPool.query('DELETE FROM write_ahead');
  });

  afterAll(async () => {
    await app.close();
  });

  describe('health endpoints', () => {
    it('GET /health/live returns 200', async () => {
      const res = await app.inject({ method: 'GET', url: '/health/live' });
      expect(res.statusCode).toBe(200);
    });

    it('GET /health/ready returns 200 with the readiness payload', async () => {
      const res = await app.inject({ method: 'GET', url: '/health/ready' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ ready: true, checks: { writeAheadStore: true } });
    });
  });

  describe.each(['/QUOTES', '/FXQUOTES', '/TRANSFERS', '/FXTRANSFERS'])('POST %s', (url) => {
    const validEnvelope = {
      msgType: 'request',
      eventType: 'QUOTE',
      id: 'txn-1',
      correlationId: 'corr-1',
      'fspiop-source': 'payerfsp',
      body: { foo: 'bar' },
      timestamp: new Date().toISOString(),
    };

    it('acknowledges a valid envelope with 200 and durably persists it', async () => {
      const res = await app.inject({ method: 'POST', url, payload: validEnvelope });
      expect(res.statusCode).toBe(200);
      const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('pending');
    });

    it('rejects a missing required field with 400 and dead-letters it with a synthetic id (US-PPA-03)', async () => {
      const { id: _id, ...withoutId } = validEnvelope;
      const res = await app.inject({ method: 'POST', url, payload: withoutId });
      expect(res.statusCode).toBe(400);
      const { rows } = await mockPool.query("SELECT * FROM write_ahead WHERE id LIKE 'invalid:%'");
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('failed');
      expect(rows[0].error.code).toBe('VALIDATION_FAILED');
      expect(rows[0].error.description).toContain('id');
      expect(rows[0].envelope).toMatchObject(withoutId);
    });

    it('rejects an unrecognised field with 400 and dead-letters it under its own id (US-PPA-03)', async () => {
      const res = await app.inject({ method: 'POST', url, payload: { ...validEnvelope, extra: 'nope' } });
      expect(res.statusCode).toBe(400);
      const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows).toHaveLength(1);
      expect(rows[0].status).toBe('failed');
      expect(rows[0].error.code).toBe('VALIDATION_FAILED');
    });

    it('returns 503 and does not ack when the write-ahead store is unreachable', async () => {
      const spy = jest.spyOn(mockPool, 'query').mockRejectedValueOnce(new Error('connection refused'));
      const res = await app.inject({ method: 'POST', url, payload: validEnvelope });
      expect(res.statusCode).toBe(503);
      spy.mockRestore();
      const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows).toHaveLength(0);
    });

    it('returns 503 and does not ack when ValKey is unreachable', async () => {
      const spy = jest.spyOn(mockRedis, 'ping').mockRejectedValueOnce(new Error('connection refused'));
      const res = await app.inject({ method: 'POST', url, payload: validEnvelope });
      expect(res.statusCode).toBe(503);
      spy.mockRestore();
      const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows).toHaveLength(0);
    });

    it('returns 503 when the write-ahead store is reachable but the write fails', async () => {
      const realQuery = mockPool.query.bind(mockPool);
      const spy = jest
        .spyOn(mockPool, 'query')
        // 1st call: isWriteAheadStoreReachable's SELECT 1 - let it succeed for real.
        .mockImplementationOnce((...args: Parameters<typeof realQuery>) => realQuery(...args))
        // 2nd call: writeAhead's INSERT - simulate a write failure.
        .mockImplementationOnce(() => {
          throw new Error('write failed');
        });
      const res = await app.inject({ method: 'POST', url, payload: validEnvelope });
      expect(res.statusCode).toBe(503);
      spy.mockRestore();
    });
  });
});
