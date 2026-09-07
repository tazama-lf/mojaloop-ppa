/**
 * Correlation-state merge script (US-PPA-06, FSD §6.4.5's atomicity
 * requirement) - a TS-exported string, not a `.lua` asset file, for the same
 * reason `write-ahead.ts`/`idempotency.ts`'s DDL are TS strings: the
 * Dockerfile's final stage only copies `build/`, not `src/`, so a raw file
 * would not survive into the production image.
 *
 * Run via `EVAL` as one atomic step - see `clients/cache.ts`'s `mergeState`
 * for why that atomicity is what makes concurrent-replica merges safe.
 *
 * KEYS[1] `correlation:<anchor>`
 * ARGV[1] correlationId
 * ARGV[2] createdAt - only takes effect on this leg's first-ever merge (HSETNX)
 * ARGV[3] updatedAt - written unconditionally, every merge
 * ARGV[4] field name to merge, or '' to only touch/refresh the entry (TRANSFER events)
 * ARGV[5] JSON-encoded value for that field (ignored if ARGV[4] is '')
 * ARGV[6] TTL seconds - refreshed on every merge
 */
export const mergeStateScript = `
redis.call('HSETNX', KEYS[1], 'correlationId', ARGV[1])
redis.call('HSETNX', KEYS[1], 'createdAt', ARGV[2])
redis.call('HSET', KEYS[1], 'updatedAt', ARGV[3])
if ARGV[4] ~= '' then
  redis.call('HSET', KEYS[1], ARGV[4], ARGV[5])
end
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[6]))
return redis.call('HGETALL', KEYS[1])
`;
