import { randomUUID } from 'node:crypto';
import { getPool, isPostgresReachable } from '../clients/postgres.js';
import { configuration } from '../config.js';
import type { EventEnvelope } from '../interfaces/event-envelope.js';
import { WriteAheadStatus, type WriteAheadEntry, type WriteAheadSweepResult } from '../interfaces/write-ahead.js';
import { loggerService } from '../logger.js';

/**
 * Write-ahead/DLQ store (US-PPA-02), backed by Postgres (FSD §4.7).
 *
 * `write` is the durable-ack gate: PPA must not return 200 to MLA until this
 * resolves. `resolve`/`markFailed` are the entry's lifecycle, driven by later
 * pipeline stages (US-PPA-02 Method step 5) - not called from this story.
 */

const NO_ATTEMPTS = 0;
const ATTEMPT_INCREMENT = 1;
const FIRST_ROW = 0;

/** Column aliases so a row query result is already `WriteAheadEntry`-shaped - no separate row type or mapping function needed for a casing difference. */
const SELECT_ENTRY_COLUMNS = `
  id, correlation_id AS "correlationId", event_type AS "eventType", msg_type AS "msgType",
  envelope, status, error, attempts, created_at AS "createdAt", updated_at AS "updatedAt"
`;

export const isWriteAheadStoreReachable = isPostgresReachable;

export async function writeAhead(envelope: EventEnvelope): Promise<void> {
  await getPool().query(
    `INSERT INTO write_ahead (id, correlation_id, event_type, msg_type, envelope, status)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE SET envelope = EXCLUDED.envelope, updated_at = now()`,
    [envelope.id, envelope.correlationId, envelope.eventType, envelope.msgType, JSON.stringify(envelope), WriteAheadStatus.Pending],
  );
}

export async function resolveWriteAhead(id: string): Promise<void> {
  await getPool().query('UPDATE write_ahead SET status = $1, updated_at = now() WHERE id = $2', [WriteAheadStatus.Completed, id]);
}

export async function markWriteAheadFailed(id: string, error: { code: string; description: string }): Promise<void> {
  await getPool().query('UPDATE write_ahead SET status = $1, error = $2, updated_at = now() WHERE id = $3', [
    WriteAheadStatus.Failed,
    JSON.stringify(error),
    id,
  ]);
}

/**
 * Persists the outcome of an ajv rejection - this function does no
 * validation itself. ajv (`clients/fastify.ts`'s `setErrorHandler`) is the
 * sole validator, reused as-is, both for US-PPA-03's structural checks and
 * for anything additionalProperties/format-related; `failedCheck` is
 * ajv's own message, just formatted.
 *
 * A separate insert (not `write` + `markFailed`) because the envelope never
 * reached `writeAhead` - it failed before any row existed for this id, so
 * there is nothing to transition. It may also be missing the very fields
 * (`id`, `correlationId`, ...) that a normal INSERT would key or require -
 * a synthetic id keeps the row insertable without silently discarding the
 * rejected payload. The envelope is persisted verbatim: PII fields are
 * already tokenized upstream by MLA's PII-protection component (FSD
 * §4.6/§4.7/§10.3), so there is nothing left for PPA to mask.
 */
export async function writeAheadValidationFailure(rawEnvelope: unknown, failedCheck: string): Promise<void> {
  const body = rawEnvelope !== null && typeof rawEnvelope === 'object' ? (rawEnvelope as Record<string, unknown>) : {};
  const id = typeof body.id === 'string' && body.id !== '' ? body.id : `invalid:${randomUUID()}`;
  const correlationId = typeof body.correlationId === 'string' ? body.correlationId : '';
  const eventType = typeof body.eventType === 'string' ? body.eventType : '';
  const msgType = typeof body.msgType === 'string' ? body.msgType : '';

  await getPool().query(
    `INSERT INTO write_ahead (id, correlation_id, event_type, msg_type, envelope, status, error)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (id) DO NOTHING`,
    [
      id,
      correlationId,
      eventType,
      msgType,
      JSON.stringify(rawEnvelope),
      WriteAheadStatus.Failed,
      JSON.stringify({ code: 'VALIDATION_FAILED', description: failedCheck }),
    ],
  );
  loggerService.warn(`Envelope failed ingress validation and was dead-lettered as ${id}: ${failedCheck}`, 'writeAheadValidationFailure');
}

async function getPendingEntries(): Promise<WriteAheadEntry[]> {
  const { rows } = await getPool().query<Omit<WriteAheadEntry, 'error'> & { error: { code: string; description: string } | null }>(
    `SELECT ${SELECT_ENTRY_COLUMNS} FROM write_ahead WHERE status = $1 ORDER BY created_at ASC`,
    [WriteAheadStatus.Pending],
  );
  // Postgres returns an absent `error` as null; the domain type wants it omitted, not null (exactOptionalPropertyTypes).
  return rows.map(({ error, ...entry }): WriteAheadEntry => (error === null ? entry : { ...entry, error }));
}

async function incrementAttempts(id: string): Promise<number> {
  const { rows } = await getPool().query<{ attempts: number }>(
    'UPDATE write_ahead SET attempts = attempts + 1, updated_at = now() WHERE id = $1 RETURNING attempts',
    [id],
  );
  return rows[FIRST_ROW]?.attempts ?? NO_ATTEMPTS;
}

/**
 * Startup sweep (US-PPA-02 addendum): a crash-orphaned `pending` entry means
 * the message itself was fine - PPA just died mid-flight - so it is
 * auto-resumed, not left for manual replay. `reprocess` is injected rather
 * than hard-coded because no downstream pipeline exists yet in this repo
 * (Epic 7); once it does, the caller wires the real one in here.
 *
 * Bounded by `configuration.postgres.sweepMaxAttempts` so a genuinely
 * poisonous entry converges to the DLQ (`markWriteAheadFailed`, which
 * already raises the FSD §4.7 alert) instead of retrying forever - the same
 * retry-then-dead-letter shape US-PPA-13 already applies to TMS delivery.
 */
type SweepOutcome = 'resumed' | 'deadLettered' | 'stillPending';

async function sweepOne(entry: WriteAheadEntry, reprocess: (envelope: EventEnvelope) => Promise<void>): Promise<SweepOutcome> {
  try {
    await reprocess(entry.envelope);
    await resolveWriteAhead(entry.id);
    return 'resumed';
  } catch (err) {
    const attempts = await incrementAttempts(entry.id);
    if (attempts < configuration.postgres.sweepMaxAttempts) return 'stillPending';

    const message = err instanceof Error ? err.message : String(err);
    await markWriteAheadFailed(entry.id, {
      code: 'SWEEP_EXHAUSTED',
      description: `Auto-resume failed after ${attempts} attempts: ${message}`,
    });
    loggerService.warn(`Write-ahead entry ${entry.id} exhausted its retry budget and was dead-lettered`, 'sweepPendingEntries');
    return 'deadLettered';
  }
}

export async function sweepPendingEntries(reprocess: (envelope: EventEnvelope) => Promise<void>): Promise<WriteAheadSweepResult> {
  const pending = await getPendingEntries();
  const outcomes = await Promise.all(pending.map(async (entry) => await sweepOne(entry, reprocess)));

  const result: WriteAheadSweepResult = {
    found: pending.length,
    resumed: outcomes.filter((o) => o === 'resumed').length,
    deadLettered: outcomes.filter((o) => o === 'deadLettered').length,
    stillPending: outcomes.filter((o) => o === 'stillPending').length,
  };
  if (result.found > NO_ATTEMPTS) {
    loggerService.log(
      `Startup sweep: ${result.found} pending entr${result.found === ATTEMPT_INCREMENT ? 'y' : 'ies'}, ${result.resumed} resumed, ${result.deadLettered} dead-lettered, ${result.stillPending} still pending`,
      'sweepPendingEntries',
    );
  }
  return result;
}
