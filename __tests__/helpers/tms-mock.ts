import { jest } from '@jest/globals';

/**
 * Mocks `clients/tms.js` wholesale so pipeline-level tests never attempt a
 * real network call (no real mTLS certs, no real TMS) - always succeeds on
 * the first attempt, which is what every `pipeline.service.test.ts` case
 * needs once local validation passes; failure-path behaviour (4xx/5xx/retry/
 * circuit-breaker) is covered directly in `dispatch.service.test.ts` via its
 * own injectable `postToTmsFn` parameter, which doesn't need this mock at
 * all. Deliberately a plain function, not `jest.fn()` - `jest.config.ts`'s
 * `resetMocks: true` would otherwise wipe this default implementation
 * before every single test. Must be imported before any dynamic import of a
 * module that transitively imports `clients/tms.js` (mocks register at
 * import time).
 */
jest.unstable_mockModule('../../src/clients/tms.js', () => ({
  postToTms: async () => await Promise.resolve({ kind: 'success' as const }),
}));
