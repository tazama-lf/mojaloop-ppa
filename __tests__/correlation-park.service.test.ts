import { beforeEach, describe, expect, it } from '@jest/globals';
import './helpers/ioredis-package-mock.js';
import { mockPool } from './helpers/postgres-mock.js';

const { initializeCacheClient, mergeState } = await import('../src/clients/cache.js');
const Redis = (await import('ioredis')).Redis;
const { parkAtRiskCorrelations } = await import('../src/services/correlation-park.service.js');
const { getParkedCorrelation } = await import('../src/services/parked-correlation.service.js');

const raw = new Redis();

describe('correlation-park.service (US-PPA-16)', () => {
  beforeEach(async () => {
    await initializeCacheClient();
    await mockPool.query('DELETE FROM parked_correlation');
    await raw.flushall(); // isolates each test's correlation keys - a prior test's key can otherwise still be "at risk" (its TTL hasn't naturally lapsed yet) once its own parked_correlation row is cleared above
  });

  it('parks every in-progress leg within the threshold and reports how many', async () => {
    const anchor = 'park-scan-1';
    await mergeState(anchor, 'corr-1', 'pacs008SentIds', { instrId: 'i-1', endToEndId: 'e-1' });
    await raw.expire(`correlation:${anchor}`, 5);

    const parked = await parkAtRiskCorrelations(10);
    expect(parked).toBeGreaterThanOrEqual(1);
    expect((await getParkedCorrelation(anchor))?.pacs008SentIds).toEqual({ instrId: 'i-1', endToEndId: 'e-1' });
  });

  it('does not re-park (and does not recount) a leg already parked from an earlier scan', async () => {
    const anchor = 'park-scan-2';
    await mergeState(anchor, 'corr-2', 'pacs008SentIds', { instrId: 'i-2', endToEndId: 'e-2' });
    await raw.expire(`correlation:${anchor}`, 5);

    const first = await parkAtRiskCorrelations(10);
    expect(first).toBeGreaterThanOrEqual(1);
    const second = await parkAtRiskCorrelations(10);
    // Nothing *new* to park this cycle - `anchor` is already parked, and no other
    // at-risk leg was introduced between the two calls.
    expect(second).toBe(0);
  });

  it('reports zero when nothing is at risk', async () => {
    const anchor = 'park-scan-3';
    await mergeState(anchor, 'corr-3', 'pacs008SentIds', { instrId: 'i-3', endToEndId: 'e-3' });
    await raw.expire(`correlation:${anchor}`, 300);

    expect(await parkAtRiskCorrelations(10)).toBe(0);
    expect(await getParkedCorrelation(anchor)).toBeUndefined();
  });
});
