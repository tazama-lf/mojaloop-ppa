/**
 * US-PPA-15's `replay-of` audit trail. Deliberately scoped to just what this
 * story needs (an operator replay's outcome, pointing back at the entry it
 * replayed) - not the full FSD §10.4 audit log (isoMessageType, retry count,
 * degraded flag, DLQ reference, replay-of pointer), which is a
 * cross-cutting concern spanning stages this codebase hasn't built yet.
 *
 * A separate table from `write_ahead`, not a second row in it: `write_ahead`
 * is keyed by `{id, msgType}` (one row per acked envelope), so it
 * structurally can't hold a second, distinct row for a replay of that same
 * key. `target_id` is `${id}/${msgType}` (`write-ahead.service.ts`'s
 * `replayWriteAhead`), matching the row being replayed - "the original
 * entry" the AC's `replay-of` pointer refers to.
 */
export const auditLogSchemaSql = `
CREATE TABLE IF NOT EXISTS audit_log (
  id          BIGSERIAL PRIMARY KEY,
  event       TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  outcome     TEXT NOT NULL,
  detail      JSONB,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS audit_log_target_id_idx ON audit_log (target_id);
`;
