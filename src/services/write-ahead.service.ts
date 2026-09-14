import { randomUUID } from 'node:crypto';
import { getPool, isPostgresReachable } from '../clients/postgres.js';
import { configuration } from '../config.js';
import type { IsoMessageType } from '../interfaces/classification.js';
import type { EventEnvelope } from '../interfaces/event-envelope.js';
import { WriteAheadStatus, type ReplayOutcome, type WriteAheadEntry, type WriteAheadSweepResult } from '../interfaces/write-ahead.js';
import { loggerService } from '../logger.js';
import { classifyTrigger } from './classification.service.js';
import { isTmsCircuitOpen } from './circuit-breaker.service.js';
import { writeAuditLog } from './audit-log.service.js';
import { recordDlqWrite } from './metrics.service.js';

/**
 * Write-ahead/DLQ store (US-PPA-02), backed by Postgres (FSD §4.7).
 *
 * `write` is the durable-ack gate: PPA must not return 200 to MLA until this
 * resolves. `resolve`/`markFailed` are the entry's lifecycle, driven by later
 * pipeline stages (US-PPA-02 Method step 5) - not called from this story.
 *
 * Every function below takes both `id` and `msgType` to address a row - see
 * `schemas/write-ahead.ts`'s doc comment for why `id` alone is not unique
 * (a real, found-and-fixed data-integrity bug: request and callback share
 * an `id`, so a single-column key let one silently overwrite the other's
 * `envelope` mid-flight).
 */

const NO_ATTEMPTS = 0;
const ATTEMPT_INCREMENT = 1;
const FIRST_ROW = 0;
const MS_PER_DAY = 86400000;

/** Column aliases so a row query result is already `WriteAheadEntry`-shaped - no separate row type or mapping function needed for a casing difference. */
const SELECT_ENTRY_COLUMNS = `
  id, correlation_id AS "correlationId", event_type AS "eventType", msg_type AS "msgType",
  envelope, status, error, attempts, iso_message_type AS "isoMessageType", created_at AS "createdAt", updated_at AS "updatedAt"
`;

type EntryRow = Omit<WriteAheadEntry, 'error' | 'isoMessageType'> & {
  error: { code: string; description: string } | null;
  isoMessageType: IsoMessageType | null;
};

/** Postgres returns an absent nullable column as `null`; the domain type wants such fields omitted, not `null` (`exactOptionalPropertyTypes`). */
function rowToEntry({ error, isoMessageType, ...entry }: EntryRow): WriteAheadEntry {
  return {
    ...entry,
    ...(error === null ? {} : { error }),
    ...(isoMessageType === null ? {} : { isoMessageType }),
  };
}

export const isWriteAheadStoreReachable = isPostgresReachable;

export async function writeAhead(envelope: EventEnvelope): Promise<void> {
  await getPool().query(
    `INSERT INTO write_ahead (id, correlation_id, event_type, msg_type, envelope, status)
     VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (id, msg_type) DO UPDATE SET envelope = EXCLUDED.envelope, updated_at = now()`,
    [envelope.id, envelope.correlationId, envelope.eventType, envelope.msgType, JSON.stringify(envelope), WriteAheadStatus.Pending],
  );
}

export async function resolveWriteAhead(id: string, msgType: string): Promise<void> {
  await getPool().query('UPDATE write_ahead SET status = $1, updated_at = now() WHERE id = $2 AND msg_type = $3', [
    WriteAheadStatus.Completed,
    id,
    msgType,
  ]);
}

/** `isoMessageType` is recorded when the caller already knows it (US-PPA-15 AC) - `undefined` when the trigger was never determined (e.g. `ANCHOR_UNRESOLVED`). Every call raises the DLQ-write alert (US-PPA-15 AC) - this is the one choke point every dead-letter path already funnels through. */
export async function markWriteAheadFailed(
  id: string,
  msgType: string,
  error: { code: string; description: string },
  isoMessageType?: IsoMessageType,
): Promise<void> {
  await getPool().query(
    'UPDATE write_ahead SET status = $1, error = $2, iso_message_type = $3, updated_at = now() WHERE id = $4 AND msg_type = $5',
    [WriteAheadStatus.Failed, JSON.stringify(error), isoMessageType ?? null, id, msgType],
  );
  recordDlqWrite(error.code);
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
     ON CONFLICT (id, msg_type) DO NOTHING`,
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
  recordDlqWrite('VALIDATION_FAILED');
  loggerService.warn(`Envelope failed ingress validation and was dead-lettered as ${id}: ${failedCheck}`, 'writeAheadValidationFailure');
}

async function getPendingEntries(): Promise<WriteAheadEntry[]> {
  const { rows } = await getPool().query<EntryRow>(
    `SELECT ${SELECT_ENTRY_COLUMNS} FROM write_ahead WHERE status = $1 ORDER BY created_at ASC`,
    [WriteAheadStatus.Pending],
  );
  return rows.map(rowToEntry);
}

/** US-PPA-15: looks up one entry by `{id, msgType}`, for the operator-replay route - `undefined` if it doesn't exist at all (the route distinguishes this from "exists but isn't failed"). */
export async function getWriteAheadEntry(id: string, msgType: string): Promise<WriteAheadEntry | undefined> {
  const { rows } = await getPool().query<EntryRow>(`SELECT ${SELECT_ENTRY_COLUMNS} FROM write_ahead WHERE id = $1 AND msg_type = $2`, [
    id,
    msgType,
  ]);
  const row = rows[FIRST_ROW];
  return row === undefined ? undefined : rowToEntry(row);
}

async function incrementAttempts(id: string, msgType: string): Promise<number> {
  const { rows } = await getPool().query<{ attempts: number }>(
    'UPDATE write_ahead SET attempts = attempts + 1, updated_at = now() WHERE id = $1 AND msg_type = $2 RETURNING attempts',
    [id, msgType],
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
 *
 * **Outcome is read from the entry's own resulting status, not inferred
 * from whether `reprocess` threw.** It used to be inferred - "no exception
 * means success" - which was true back when anything past classification
 * ended in a genuine `throw` (Epic 7 didn't exist yet). It stopped being
 * true once Epic 8-13 landed: every real dead-letter path in
 * `processEnvelope` now (ANCHOR_UNRESOLVED, LOCAL_VALIDATION_FAILED,
 * TMS_CLIENT_ERROR/DELIVERY_FAILED) dead-letters the entry *itself* and
 * returns normally, without throwing - so "no exception" stopped meaning
 * "succeeded." Discovered building US-PPA-15's replay (which hit the exact
 * same inference), fixed here too since it's the same underlying bug, not
 * a replay-specific one.
 */
type SweepOutcome = 'resumed' | 'deadLettered' | 'stillPending';

async function sweepOne(entry: WriteAheadEntry, reprocess: (envelope: EventEnvelope) => Promise<void>): Promise<SweepOutcome> {
  let failureMessage: string | undefined;
  try {
    await reprocess(entry.envelope);
  } catch (err) {
    failureMessage = err instanceof Error ? err.message : String(err);
  }

  const statusAfter = (await getWriteAheadEntry(entry.id, entry.msgType))?.status;
  if (statusAfter === WriteAheadStatus.Completed) return 'resumed';
  // Already a genuine, specific dead-letter `processEnvelope` wrote itself (e.g. ANCHOR_UNRESOLVED) -
  // trust it as-is; don't touch attempts/budget or overwrite its more specific reason.
  if (failureMessage === undefined && statusAfter === WriteAheadStatus.Failed) return 'deadLettered';
  // A clean return that left the entry `pending` because the PPA->TMS circuit breaker is open right
  // now is not this entry's fault - `dispatch.service.ts`'s own contract is that breaker-open never
  // dead-letters an otherwise-good message. Don't burn the sweep's own budget on it either.
  if (failureMessage === undefined && statusAfter === WriteAheadStatus.Pending && isTmsCircuitOpen()) {
    return 'stillPending';
  }

  // Still not genuinely resolved - reprocess threw, or it returned cleanly but left the entry
  // pending for some other reason - count toward the retry budget either way.
  const attempts = await incrementAttempts(entry.id, entry.msgType);
  if (attempts < configuration.postgres.sweepMaxAttempts) return 'stillPending';

  const description =
    failureMessage === undefined
      ? `Auto-resume did not complete after ${attempts} attempts (entry left pending)`
      : `Auto-resume failed after ${attempts} attempts: ${failureMessage}`;
  await markWriteAheadFailed(
    entry.id,
    entry.msgType,
    { code: 'SWEEP_EXHAUSTED', description },
    classifyTrigger(entry.envelope)?.isoMessageType,
  );
  loggerService.warn(
    `Write-ahead entry ${entry.id}/${entry.msgType} exhausted its retry budget and was dead-lettered`,
    'sweepPendingEntries',
  );
  return 'deadLettered';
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

/**
 * US-PPA-15: operator-triggered replay - re-injects a `failed` entry through
 * the same `processEnvelope` the startup sweep and live ingress already
 * share (one reprocessing path, not a second one to keep in sync), and
 * writes its own `replay-of` audit entry either way (AC: "every replay
 * writes its own audit log entry, including a replay-of pointer"). Unlike
 * the startup sweep, a replay failure doesn't retry or count against any
 * budget - it's a single, deliberate operator action.
 *
 * Outcome is read from the entry's resulting status, not inferred from
 * whether `reprocess` threw - see `sweepOne`'s doc comment above for why
 * that inference is wrong (the same bug, fixed in both places together).
 */
export async function replayWriteAhead(
  id: string,
  msgType: string,
  reprocess: (envelope: EventEnvelope) => Promise<void>,
): Promise<ReplayOutcome> {
  const entry = await getWriteAheadEntry(id, msgType);
  if (entry === undefined) return 'notFound';
  if (entry.status !== WriteAheadStatus.Failed) return 'notFailed';

  let failureMessage: string | undefined;
  try {
    await reprocess(entry.envelope);
  } catch (err) {
    failureMessage = err instanceof Error ? err.message : String(err);
  }

  const auditTarget = `${id}/${msgType}`;
  const statusAfter = (await getWriteAheadEntry(id, msgType))?.status;
  if (statusAfter === WriteAheadStatus.Completed) {
    await writeAuditLog('replay', auditTarget, 'resumed');
    loggerService.log(`DLQ entry ${auditTarget} replayed successfully`, 'replayWriteAhead');
    return 'resumed';
  }

  // A replay's entry always starts `Failed` (this function's own precondition above) - so unlike
  // `sweepOne`'s `pending` entries, a breaker-open `dispatchToTms` call (which returns before
  // touching the row at all) leaves this row exactly as it was: still `Failed`, not `Pending`. That
  // makes it indistinguishable from "processEnvelope re-dead-lettered with a genuinely new, more
  // specific reason" by status alone - so this checks the breaker directly rather than inferring
  // from status. Reporting this as a generic `failed` (what the code below would otherwise do) isn't
  // *wrong* - nothing about this entry actually gets corrupted - but it wrongly tells the operator
  // "something is broken here" when the real answer is "TMS is down, try again shortly."
  if (failureMessage === undefined && isTmsCircuitOpen()) {
    await writeAuditLog('replay', auditTarget, 'deferred');
    loggerService.warn(`DLQ entry ${auditTarget} replay deferred - PPA->TMS circuit breaker is open`, 'replayWriteAhead');
    return 'deferred';
  }

  // Not resolved. If `processEnvelope` already re-dead-lettered it itself with its own specific
  // reason (returned cleanly, status is `failed`), that's more accurate than a generic one - leave
  // it alone. Otherwise (it threw, or left the entry `pending` for some other reason) write a fresh
  // `REPLAY_FAILED` so this specific attempt has a real trail, rather than a silent no-op.
  if (failureMessage !== undefined || statusAfter !== WriteAheadStatus.Failed) {
    const description = failureMessage ?? 'Replay did not complete - entry left pending';
    await markWriteAheadFailed(id, msgType, { code: 'REPLAY_FAILED', description }, entry.isoMessageType);
  }
  await writeAuditLog('replay', auditTarget, 'failed', failureMessage === undefined ? undefined : { error: failureMessage });
  loggerService.warn(`DLQ entry ${auditTarget} replay did not succeed`, 'replayWriteAhead');
  return 'failed';
}

/** US-PPA-15 AC: "DLQ entries have a 90-day retention period, after which they are purged." Only `failed` rows - `pending`/`completed` entries aren't DLQ entries. Returns the number of rows removed. */
export async function purgeExpiredDlqEntries(retentionDays: number = configuration.dlq.retentionDays): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * MS_PER_DAY).toISOString();
  const { rowCount } = await getPool().query('DELETE FROM write_ahead WHERE status = $1 AND updated_at < $2', [
    WriteAheadStatus.Failed,
    cutoff,
  ]);
  return rowCount ?? NO_ATTEMPTS;
}

let purgeTimer: NodeJS.Timeout | undefined;

/**
 * No external job scheduler exists in this codebase - a simple in-process
 * interval timer, not an assumed cron (flagged as an operational choice in
 * the story's own Todos, not just a code one). `unref()` so a lone pending
 * timer never keeps the process alive on its own during shutdown.
 */
/* istanbul ignore next -- real interval wiring, exercised via a real boot; `purgeExpiredDlqEntries` itself is unit-tested directly */
export function startDlqPurgeScheduler(): void {
  if (purgeTimer !== undefined) return;
  purgeTimer = setInterval(() => {
    purgeExpiredDlqEntries()
      .then((purged) => {
        if (purged > NO_ATTEMPTS) {
          loggerService.log(
            `DLQ purge: removed ${purged} entr${purged === ATTEMPT_INCREMENT ? 'y' : 'ies'} older than ${configuration.dlq.retentionDays} days`,
            'dlqPurgeScheduler',
          );
        }
      })
      .catch((err: unknown) => {
        loggerService.error('DLQ purge failed', err, 'dlqPurgeScheduler');
      });
  }, configuration.dlq.purgeIntervalMs);
  purgeTimer.unref();
}

/* istanbul ignore next -- paired with startDlqPurgeScheduler above */
export function stopDlqPurgeScheduler(): void {
  if (purgeTimer !== undefined) {
    clearInterval(purgeTimer);
    purgeTimer = undefined;
  }
}
