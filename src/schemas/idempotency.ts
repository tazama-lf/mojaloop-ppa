/**
 * US-PPA-04's durable dedup facts - deliberately a separate table from
 * `write_ahead`, not a third write-path on it: this tracks "have I already
 * processed this {id}:{isoMessageType} pair," a fact distinct from any one
 * envelope's own record. Postgres, not ValKey (AC): ValKey's `volatile-lru`
 * eviction could silently evict a dedup key and re-admit a duplicate.
 *
 * No expiry column: rows are never purged, which trivially satisfies "TTL
 * must exceed the widest plausible re-delivery window" (AC) without needing
 * one. Revisit only if table growth becomes an operational concern.
 */
export const idempotencySchemaSql = `
CREATE TABLE IF NOT EXISTS processed_pairs (
  id               TEXT NOT NULL,
  iso_message_type TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, iso_message_type)
);
`;
