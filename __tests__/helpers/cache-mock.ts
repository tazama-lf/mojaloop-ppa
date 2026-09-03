import { jest } from '@jest/globals';
import RedisMock from 'ioredis-mock';

/**
 * In-memory Redis-compatible client (ioredis-mock), swapped in for
 * `src/clients/cache.ts` so tests are hermetic - no real ValKey needed. Must
 * be imported before any dynamic import of a module that transitively
 * imports `clients/cache.js` (mocks register at import time).
 */
export const mockRedis = new RedisMock();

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
}));
