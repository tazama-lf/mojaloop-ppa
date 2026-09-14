import { Pool } from 'pg';
import { configuration } from '../config.js';
import { auditLogSchemaSql } from '../schemas/audit-log.js';
import { idempotencySchemaSql } from '../schemas/idempotency.js';
import { parkedCorrelationSchemaSql } from '../schemas/parked-correlation.js';
import { writeAheadSchemaSql } from '../schemas/write-ahead.js';

/**
 * PPA's write-ahead/DLQ Postgres pool (FSD §4.7) - kept entirely separate
 * from Tazama's own Postgres/Redis/NATS, mirroring the precedent already set
 * for PPA's ValKey cache (§4.5).
 */

let pool: Pool | undefined;

export function getPool(): Pool {
  pool ??= new Pool({
    host: configuration.postgres.host,
    port: configuration.postgres.port,
    user: configuration.postgres.user,
    password: configuration.postgres.password,
    database: configuration.postgres.database,
    ssl: configuration.postgres.ssl,
    max: configuration.postgres.poolMax,
  });
  return pool;
}

export async function initializePostgresClient(): Promise<Pool> {
  const client = getPool();
  await client.query(writeAheadSchemaSql);
  await client.query(idempotencySchemaSql);
  await client.query(auditLogSchemaSql);
  await client.query(parkedCorrelationSchemaSql);
  return client;
}

export async function isPostgresReachable(): Promise<boolean> {
  try {
    await getPool().query('SELECT 1');
    return true;
  } catch {
    return false;
  }
}

export async function destroyPostgresClient(): Promise<void> {
  await getPool().end();
}
