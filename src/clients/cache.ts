import { Redis } from 'ioredis';
import { configuration } from '../config.js';
import type { MergeableField, TransactionState } from '../interfaces/correlation.js';
import { loggerService } from '../logger.js';
import { mergeStateScript } from '../schemas/correlation.js';

/**
 * ValKey (Redis-compatible) client. Step-1 reachability probe (US-PPA-02)
 * plus correlation-state merging (US-PPA-05/06, FSD §4.5, §6.4).
 */

const CORRELATION_KEY_PREFIX = 'correlation:';
const MERGE_SCRIPT_NUM_KEYS = 1;

/** One string->string mapping per namespace, TTL-bound. See `correlation.service.ts`'s `resolveAnchor` for why this exists and how it's used. */
export type IdMapNamespace = 'quote' | 'fxtransfer';

const idMapKey = (namespace: IdMapNamespace, id: string): string => `${namespace}-id-map:${id}`;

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

/** Parse one hash field back into the sub-object it was JSON-encoded from, or undefined if the field was never merged. */
const parseField = (raw: string | undefined): Record<string, unknown> | undefined =>
  raw === undefined ? undefined : (JSON.parse(raw) as Record<string, unknown>);

const FIELD_VALUE_STRIDE = 2;
const VALUE_OFFSET = 1;

/** Redis's Lua HGETALL reply arrives as a flat `[field, value, field, value, ...]` array - fold it into a hash first. */
const flatToHash = (flat: string[]): Record<string, string> => {
  const hash: Record<string, string> = {};
  for (let i = 0; i < flat.length; i += FIELD_VALUE_STRIDE) {
    const field = flat[i];
    const value = flat[i + VALUE_OFFSET];
    if (field !== undefined && value !== undefined) hash[field] = value;
  }
  return hash;
};

interface Pin {
  msgId: string;
  creDtTm: string;
}

/** One pinned `{msgId, creDtTm}` field per translated message type (US-PPA-08/09/10/11) - see `TransactionState`'s doc comment for why each gets its own field rather than a shared map. */
const PIN_FIELDS = ['pain001Pin', 'pain013Pin', 'pacs008Pin', 'pacs002Pin'] as const;

/** Parses whichever pin fields are actually present in the hash into a partial record, keyed by field name. */
function parsePins(hash: Record<string, string | undefined>): Partial<Record<(typeof PIN_FIELDS)[number], Pin>> {
  const pins: Partial<Record<(typeof PIN_FIELDS)[number], Pin>> = {};
  for (const field of PIN_FIELDS) {
    const value = parseField(hash[field]) as Pin | undefined;
    if (value !== undefined) pins[field] = value;
  }
  return pins;
}

interface Pacs008SentIds {
  instrId: string;
  endToEndId: string;
}

const hashToState = (key: string, hash: Record<string, string | undefined>): TransactionState => {
  const quote = parseField(hash.quote);
  const quoteCallback = parseField(hash.quoteCallback);
  const fxQuote = parseField(hash.fxQuote);
  const fxQuoteCallback = parseField(hash.fxQuoteCallback);
  const fxTransfer = parseField(hash.fxTransfer);
  const pacs008SentIds = parseField(hash.pacs008SentIds) as Pacs008SentIds | undefined;
  const pins = parsePins(hash);
  return {
    key,
    correlationId: hash.correlationId ?? '',
    createdAt: hash.createdAt ?? '',
    updatedAt: hash.updatedAt ?? '',
    ...(quote === undefined ? {} : { quote }),
    ...(quoteCallback === undefined ? {} : { quoteCallback }),
    ...(fxQuote === undefined ? {} : { fxQuote }),
    ...(fxQuoteCallback === undefined ? {} : { fxQuoteCallback }),
    ...(fxTransfer === undefined ? {} : { fxTransfer }),
    ...(pacs008SentIds === undefined ? {} : { pacs008SentIds }),
    ...pins,
  };
};

/**
 * Merges one event's cacheable data into its transaction leg's accumulated
 * state (US-PPA-06). `field` is undefined for events that only touch/refresh
 * the entry without contributing a named field (TRANSFER - see
 * `classification.service.ts`'s `classifyCacheable`).
 */
export async function mergeState(
  anchor: string,
  correlationId: string,
  field: MergeableField | undefined,
  data: Record<string, unknown> | undefined,
): Promise<TransactionState> {
  if (!client) throw new Error('Cache client is not initialized');
  const now = new Date().toISOString();
  const flat = (await client.eval(
    mergeStateScript,
    MERGE_SCRIPT_NUM_KEYS,
    `${CORRELATION_KEY_PREFIX}${anchor}`,
    correlationId,
    now,
    now,
    field ?? '',
    field === undefined ? '' : JSON.stringify(data),
    configuration.cache.correlationTtlSeconds,
  )) as string[];
  return hashToState(anchor, flatToHash(flat));
}

/** Plain read of a leg's accumulated state, no merge - for US-PPA-07's domestic/cross-border check, which decides, it doesn't contribute data. */
export async function getState(anchor: string): Promise<TransactionState> {
  if (!client) throw new Error('Cache client is not initialized');
  const hash = await client.hgetall(`${CORRELATION_KEY_PREFIX}${anchor}`);
  return hashToState(anchor, hash);
}

export async function setIdMap(namespace: IdMapNamespace, id: string, anchor: string): Promise<void> {
  if (!client) throw new Error('Cache client is not initialized');
  await client.set(idMapKey(namespace, id), anchor, 'EX', configuration.cache.correlationTtlSeconds);
}

export async function getIdMap(namespace: IdMapNamespace, id: string): Promise<string | undefined> {
  if (!client) throw new Error('Cache client is not initialized');
  const anchor = await client.get(idMapKey(namespace, id));
  return anchor ?? undefined;
}

/**
 * US-PPA-13 AC: clear a leg's accumulated correlation state once its
 * terminal message (pacs.002 - FSD §6.4.4, "not simply on pacs.008") has
 * been sent successfully. A plain `DEL`, not a TTL adjustment - the entry is
 * genuinely done, not just due to expire later.
 */
export async function clearState(anchor: string): Promise<void> {
  if (!client) throw new Error('Cache client is not initialized');
  await client.del(`${CORRELATION_KEY_PREFIX}${anchor}`);
}

/** One correlation leg found within `scanAtRiskCorrelations`'s TTL threshold, still in-progress (US-PPA-16 AC). */
export interface AtRiskLeg {
  anchor: string;
  ttlSeconds: number;
  state: TransactionState;
}

const SCAN_COUNT = 100;
const KEY_HAS_NO_TTL = -1; // exists but never expires - defensive only, `mergeState` always sets one
const INITIAL_CURSOR = '0';

/**
 * US-PPA-16: finds correlation legs within `thresholdSeconds` of their
 * ValKey TTL that are still "in-progress" per the AC (pacs.008 sent, pacs.002
 * not yet - a completed leg's key is already gone, `dispatchToTms` deletes
 * it on pacs.002 success, so a live key with `pacs008SentIds` set IS exactly
 * this condition). ValKey has no push notification for "about to expire",
 * only "expired" after the fact - so this is a periodic `SCAN`, not a
 * subscription. `SCAN` (not `KEYS`) so this never blocks the server on a
 * large keyspace; sequential per-key `TTL`/`HGETALL` calls are unavoidable
 * (no batched "TTL of these N keys" primitive), and this runs on a slow
 * interval (`correlation-park.service.ts`), not a hot path.
 */
export async function scanAtRiskCorrelations(thresholdSeconds: number): Promise<AtRiskLeg[]> {
  if (!client) throw new Error('Cache client is not initialized');
  const atRisk: AtRiskLeg[] = [];
  let cursor = INITIAL_CURSOR;
  do {
    // eslint-disable-next-line no-await-in-loop -- SCAN cursoring is inherently sequential (each call depends on the previous cursor)
    const [nextCursor, keys] = await client.scan(cursor, 'MATCH', `${CORRELATION_KEY_PREFIX}*`, 'COUNT', SCAN_COUNT);
    cursor = nextCursor;
    for (const key of keys) {
      // eslint-disable-next-line no-await-in-loop -- one key at a time, on a slow background scan, not a hot path
      const ttl = await client.ttl(key);
      if (ttl <= KEY_HAS_NO_TTL || ttl > thresholdSeconds) continue;
      const anchor = key.slice(CORRELATION_KEY_PREFIX.length);
      // eslint-disable-next-line no-await-in-loop -- see above
      const hash = await client.hgetall(key);
      const state = hashToState(anchor, hash);
      if (state.pacs008SentIds !== undefined) atRisk.push({ anchor, ttlSeconds: ttl, state });
    }
  } while (cursor !== INITIAL_CURSOR);
  return atRisk;
}

export async function destroyCacheClient(): Promise<void> {
  if (!client) return;
  await client.quit();
}
