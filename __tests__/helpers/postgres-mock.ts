import { jest } from '@jest/globals';
import { newDb } from 'pg-mem';
import { auditLogSchemaSql } from '../../src/schemas/audit-log.js';
import { idempotencySchemaSql } from '../../src/schemas/idempotency.js';
import { parkedCorrelationSchemaSql } from '../../src/schemas/parked-correlation.js';
import { writeAheadSchemaSql } from '../../src/schemas/write-ahead.js';

/**
 * In-memory Postgres-compatible pool (pg-mem), swapped in for
 * `src/clients/postgres.ts` so tests are hermetic - no real Postgres needed.
 * Must be imported before any dynamic import of a module that transitively
 * imports `clients/postgres.js` (mocks register at import time).
 */
const db = newDb();
const { Pool } = db.adapters.createPg();
export const mockPool = new Pool();
await mockPool.query(writeAheadSchemaSql);
await mockPool.query(idempotencySchemaSql);
await mockPool.query(auditLogSchemaSql);
await mockPool.query(parkedCorrelationSchemaSql);

jest.unstable_mockModule('../../src/clients/postgres.js', () => ({
  getPool: () => mockPool,
  // Real reachability logic, backed by pg-mem instead of a real Postgres
  // connection - so a test can simulate "unreachable" by making
  // mockPool.query reject, the same way a real outage would.
  isPostgresReachable: async () => {
    try {
      await mockPool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  },
  initializePostgresClient: async () => mockPool,
  destroyPostgresClient: async () => {},
}));
