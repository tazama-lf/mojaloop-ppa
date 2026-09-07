import { afterAll, beforeAll, describe, expect, it } from '@jest/globals';
import type { FastifyInstance } from 'fastify';
import { buildMetricsApp } from '../src/clients/metrics-server.js';
import { domesticTransferDiscardedCounter, recordDomesticTransferDiscarded } from '../src/services/metrics.service.js';

describe('metrics-server', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    domesticTransferDiscardedCounter.reset();
    app = await buildMetricsApp();
  });

  afterAll(async () => {
    await app.close();
  });

  it('GET /metrics returns 200 with the Prometheus content type', async () => {
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/plain');
  });

  it('reflects recorded counts in the scraped body', async () => {
    recordDomesticTransferDiscarded();
    const res = await app.inject({ method: 'GET', url: '/metrics' });
    expect(res.body).toContain('ppa_domestic_transfer_discarded_total 1');
  });
});
