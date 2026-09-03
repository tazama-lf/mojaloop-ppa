import { Redis } from 'ioredis';
import { configuration } from '../config.js';
import { loggerService } from '../logger.js';

/**
 * ValKey (Redis-compatible) client - step-1 reachability probe only
 * (US-PPA-02). Correlation-state merging (FSD §4.5, §6.4) is a later epic,
 * not this story.
 */

let client: Redis | undefined;

export async function initializeCacheClient(): Promise<Redis> {
  client = new Redis({
    host: configuration.cache.host,
    port: configuration.cache.port,
    password: configuration.cache.password,
    db: configuration.cache.db,
    lazyConnect: true,
  });
  await client.connect();
  loggerService.log(`Connected to ValKey at ${configuration.cache.host}:${configuration.cache.port}`, 'initializeCacheClient');
  return client;
}

/**
 * Reachability probe for the step-1 gate (US-PPA-02 AC #1) - what makes the
 * offset-gated back-pressure real: a failing `ping` here is a reason for the
 * router to return 503 rather than 200, independent of the write-ahead
 * store's own reachability.
 */
export async function isCacheReachable(): Promise<boolean> {
  if (!client) return false;
  try {
    await client.ping();
    return true;
  } catch {
    return false;
  }
}

export async function destroyCacheClient(): Promise<void> {
  if (!client) return;
  await client.quit();
}
