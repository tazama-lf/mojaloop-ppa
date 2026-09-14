/**
 * US-PPA-16's parked-correlation store DDL - a leg's accumulated
 * `TransactionState` snapshot, parked here before its ValKey correlation
 * entry's TTL lapses (see `services/correlation-park.service.ts`).
 *
 * A separate table from `write_ahead`, not a second row in it: `write_ahead`
 * is keyed by envelope id and shaped for one `EventEnvelope` per row; this
 * is keyed by the correlation anchor (`transferId`) and shaped for a whole
 * leg's accumulated state - the same "different shape, different table"
 * reasoning as US-PPA-15's `audit_log`. Keyed retrieval by anchor is a
 * story Assumption, not incidental - `PRIMARY KEY (anchor)` is the point.
 *
 * A plain .sql file would not survive into the production image (the
 * Dockerfile's final stage only copies `build/`, not `src/`) - a TS-exported
 * string, same as `write-ahead.ts`/`audit-log.ts`.
 */
export const parkedCorrelationSchemaSql = `
CREATE TABLE IF NOT EXISTS parked_correlation (
  anchor          TEXT PRIMARY KEY,
  correlation_id  TEXT NOT NULL,
  state           JSONB NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
`;
