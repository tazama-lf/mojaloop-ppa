import type { FastifyInstance } from 'fastify';
import { buildApp } from '../src/clients/fastify.js';

describe('router', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp();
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

    it('acknowledges a valid envelope with 200', async () => {
      const res = await app.inject({ method: 'POST', url, payload: validEnvelope });
      expect(res.statusCode).toBe(200);
    });

    it('rejects a missing required field with 400', async () => {
      const { id: _id, ...withoutId } = validEnvelope;
      const res = await app.inject({ method: 'POST', url, payload: withoutId });
      expect(res.statusCode).toBe(400);
    });

    it('rejects an unrecognised field with 400', async () => {
      const res = await app.inject({ method: 'POST', url, payload: { ...validEnvelope, extra: 'nope' } });
      expect(res.statusCode).toBe(400);
    });
  });
});
