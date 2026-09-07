import { jest } from '@jest/globals';
import RedisMock from 'ioredis-mock';

/**
 * Mocks the `ioredis` package itself (not `clients/cache.js`) - so
 * `clients/cache.ts`'s own logic (the Lua merge script, quote-id-map,
 * reachability) runs for real, backed by an in-memory ioredis-mock instance
 * instead of a real ValKey connection. Distinct from
 * `helpers/cache-mock.ts`, which mocks `clients/cache.js` wholesale for
 * tests (like `router.test.ts`) that only need the client's *interface*,
 * not its actual merge/lookup behaviour.
 */
jest.unstable_mockModule('ioredis', () => ({ Redis: RedisMock }));
