import { beforeAll, describe, expect, it } from '@jest/globals';
import './helpers/ioredis-package-mock.js';

const { getIdMap, initializeCacheClient, mergeState, setIdMap } = await import('../src/clients/cache.js');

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
});
