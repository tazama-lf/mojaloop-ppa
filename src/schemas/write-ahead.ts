/**
 * PPA's write-ahead/DLQ store DDL (FSD §4.7). One table, two write paths: the
 * write-ahead record on receipt, and the same row left as a DLQ entry on
 * failure. Run idempotently at boot until a real migration tool replaces it.
 *
 * A plain .sql file would not survive into the production image - the
 * Dockerfile's final stage only copies `build/`, not `src/` - so this is a
 * TS-exported string rather than a static asset.
 *
 * PRIMARY KEY is `(id, msg_type)`, not `id` alone - found and fixed this
 * session. Every event type's request and callback share the exact same
 * envelope `id` (confirmed empirically against the real FSD §7 corridor
 * capture - e.g. a TRANSFER's prepare and fulfil both carry the transferId
 * as `id`). Keying on `id` alone meant a second leg's `writeAhead()` call
 * silently overwrote the first leg's `envelope` column mid-flight - while
 * `status`/`error` stayed whatever the first leg had already written - a
 * genuine data-integrity/durability bug (an in-flight failure's `envelope`
 * could become a different event's content before it was even recorded),
 * not just a cosmetic one. `msg_type` (`request`/`callback`) is exactly the
 * axis that collides - two different events, same `id`, always different
 * `msg_type` - so the composite key gives every acked event its own row,
 * matching US-PPA-04's own `{id}:{isoMessageType}` idempotency-key
 * precedent for the same underlying reason.
 *
 * BREAKING for any pre-existing local/dev database created before this
 * change - `CREATE TABLE IF NOT EXISTS` will not alter an existing table's
 * primary key. Drop and let it recreate (dev-only; this codebase has never
 * shipped against a real database).
 */
export const writeAheadSchemaSql = `
CREATE TABLE IF NOT EXISTS write_ahead (
  id                TEXT NOT NULL,
  correlation_id    TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  msg_type          TEXT NOT NULL,
  envelope          JSONB NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending',
  error             JSONB,
  attempts          INTEGER NOT NULL DEFAULT 0,
  iso_message_type  TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (id, msg_type)
);
ALTER TABLE write_ahead ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
-- US-PPA-15 AC: "the isoMessageType where applicable" - nullable, since not every
-- dead-letter has a determined trigger (e.g. ANCHOR_UNRESOLVED never classifies).
ALTER TABLE write_ahead ADD COLUMN IF NOT EXISTS iso_message_type TEXT;

CREATE INDEX IF NOT EXISTS write_ahead_status_idx ON write_ahead (status);
`;
