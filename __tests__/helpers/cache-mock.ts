import { jest } from '@jest/globals';
import RedisMock from 'ioredis-mock';

/**
 * In-memory Redis-compatible client (ioredis-mock), swapped in for
 * `src/clients/cache.ts` so tests are hermetic - no real ValKey needed. Must
 * be imported before any dynamic import of a module that transitively
 * imports `clients/cache.js` (mocks register at import time).
 */
export const mockRedis = new RedisMock();

/** Deliberately unimplemented: this helper only stubs the client's reachability interface (US-PPA-02), not its merge/lookup behaviour (US-PPA-05/06) - see `ioredis-package-mock.ts` for tests that need the real logic. */
const notImplemented = (): never => {
  throw new Error('cache-mock: merge/lookup behaviour is not implemented - use ioredis-package-mock.ts instead');
};

jest.unstable_mockModule('../../src/clients/cache.js', () => ({
  initializeCacheClient: async () => mockRedis,
  isCacheReachable: async () => {
    try {
      await mockRedis.ping();
      return true;
    } catch {
      return false;
    }
  },
  destroyCacheClient: async () => {},
  mergeState: notImplemented,
  setIdMap: notImplemented,
  getIdMap: notImplemented,
  getState: notImplemented,
  clearState: notImplemented,
  scanAtRiskCorrelations: notImplemented,
}));
