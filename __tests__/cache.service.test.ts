import { beforeAll, describe, expect, it } from '@jest/globals';
import './helpers/ioredis-package-mock.js';

const { getIdMap, initializeCacheClient, mergeState, scanAtRiskCorrelations, setIdMap } = await import('../src/clients/cache.js');
const Redis = (await import('ioredis')).Redis;

const ANCHOR = '01KZRP0E6JT2BX5EA20AQPTX6F';

describe('clients/cache', () => {
  beforeAll(async () => {
    await initializeCacheClient();
  });

  describe('mergeState', () => {
    it('creates a new entry on the first merge, setting createdAt and the given field', async () => {
      const state = await mergeState(ANCHOR, 'corr-1', 'quote', { payer: 'Firstname-Test' });
      expect(state.key).toBe(ANCHOR);
      expect(state.correlationId).toBe('corr-1');
      expect(state.createdAt).toBeTruthy();
      expect(state.quote).toEqual({ payer: 'Firstname-Test' });
    });

    it('accumulates a second field into the same entry without disturbing the first', async () => {
      const anchor = `${ANCHOR}-accum`;
      await mergeState(anchor, 'corr-2', 'quote', { payer: 'A' });
      const state = await mergeState(anchor, 'corr-2', 'quoteCallback', { chrgBr: 'CRED' });
      expect(state.quote).toEqual({ payer: 'A' });
      expect(state.quoteCallback).toEqual({ chrgBr: 'CRED' });
    });

    it('does not overwrite createdAt on a second merge (HSETNX semantics)', async () => {
      const anchor = `${ANCHOR}-created-at`;
      const first = await mergeState(anchor, 'corr-3', 'quote', { a: 1 });
      const second = await mergeState(anchor, 'corr-3', 'quoteCallback', { b: 2 });
      expect(second.createdAt).toBe(first.createdAt);
    });

    it('touches/refreshes the entry with no named field when field is undefined (TRANSFER events)', async () => {
      const anchor = `${ANCHOR}-touch`;
      const state = await mergeState(anchor, 'corr-4', undefined, undefined);
      expect(state.key).toBe(anchor);
      expect(state.quote).toBeUndefined();
    });
  });

  describe('id-map', () => {
    it('returns undefined for an unmapped id', async () => {
      expect(await getIdMap('quote', 'unmapped-quote-id')).toBeUndefined();
    });

    it('resolves an id to its anchor once set, per namespace', async () => {
      await setIdMap('quote', 'quote-id-1', ANCHOR);
      expect(await getIdMap('quote', 'quote-id-1')).toBe(ANCHOR);
    });

    it('keeps namespaces independent - same id, different namespace, no collision', async () => {
      await setIdMap('quote', 'shared-id', ANCHOR);
      expect(await getIdMap('fxtransfer', 'shared-id')).toBeUndefined();
    });

    it('resolves the fxtransfer namespace independently of quote', async () => {
      await setIdMap('fxtransfer', 'commit-id-1', ANCHOR);
      expect(await getIdMap('fxtransfer', 'commit-id-1')).toBe(ANCHOR);
    });
  });

  describe('scanAtRiskCorrelations (US-PPA-16)', () => {
    // A second client instance, sharing ioredis-mock's default in-process store with the
    // one `initializeCacheClient` constructs internally - used only to force a key's TTL
    // down without going through `mergeState`'s own fixed correlationTtlSeconds.
    const raw = new Redis();

    it('finds an in-progress leg (pacs008SentIds set) within the given TTL threshold', async () => {
      const anchor = `${ANCHOR}-at-risk`;
      await mergeState(anchor, 'corr-park-1', 'pacs008SentIds', { instrId: 'i-1', endToEndId: 'e-1' });
      await raw.expire(`correlation:${anchor}`, 5);

      const atRisk = await scanAtRiskCorrelations(10);
      expect(atRisk.map((leg) => leg.anchor)).toContain(anchor);
      const found = atRisk.find((leg) => leg.anchor === anchor);
      expect(found?.state.pacs008SentIds).toEqual({ instrId: 'i-1', endToEndId: 'e-1' });
    });

    it('ignores a leg outside the TTL threshold', async () => {
      const anchor = `${ANCHOR}-not-at-risk`;
      await mergeState(anchor, 'corr-park-2', 'pacs008SentIds', { instrId: 'i-2', endToEndId: 'e-2' });
      await raw.expire(`correlation:${anchor}`, 300);

      const atRisk = await scanAtRiskCorrelations(10);
      expect(atRisk.map((leg) => leg.anchor)).not.toContain(anchor);
    });

    it('ignores a leg within the threshold that has no pacs008SentIds (not yet "in-progress" per the AC)', async () => {
      const anchor = `${ANCHOR}-no-pacs008`;
      await mergeState(anchor, 'corr-park-3', 'quote', { payer: 'X' });
      await raw.expire(`correlation:${anchor}`, 5);

      const atRisk = await scanAtRiskCorrelations(10);
      expect(atRisk.map((leg) => leg.anchor)).not.toContain(anchor);
    });
  });
});
