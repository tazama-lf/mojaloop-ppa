/**
 * PPA's write-ahead/DLQ store DDL (FSD §4.7). One table, two write paths: the
 * write-ahead record on receipt, and the same row left as a DLQ entry on
 * failure. Run idempotently at boot until a real migration tool replaces it.
 *
 * A plain .sql file would not survive into the production image - the
 * Dockerfile's final stage only copies `build/`, not `src/` - so this is a
 * TS-exported string rather than a static asset.
 */
export const writeAheadSchemaSql = `
CREATE TABLE IF NOT EXISTS write_ahead (
  id                TEXT PRIMARY KEY,
  correlation_id    TEXT NOT NULL,
  event_type        TEXT NOT NULL,
  msg_type          TEXT NOT NULL,
  envelope          JSONB NOT NULL,
  status            TEXT NOT NULL DEFAULT 'pending',
  error             JSONB,
  attempts          INTEGER NOT NULL DEFAULT 0,
  iso_message_type  TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE write_ahead ADD COLUMN IF NOT EXISTS attempts INTEGER NOT NULL DEFAULT 0;
-- US-PPA-15 AC: "the isoMessageType where applicable" - nullable, since not every
-- dead-letter has a determined trigger (e.g. ANCHOR_UNRESOLVED never classifies).
ALTER TABLE write_ahead ADD COLUMN IF NOT EXISTS iso_message_type TEXT;

CREATE INDEX IF NOT EXISTS write_ahead_status_idx ON write_ahead (status);
`;
