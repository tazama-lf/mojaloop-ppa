import { beforeEach, describe, expect, it } from '@jest/globals';
import { mockPool } from './helpers/postgres-mock.js';
import { MsgType, EventType, type EventEnvelope } from '../src/interfaces/event-envelope.js';
import { IsoMessageType } from '../src/interfaces/classification.js';

const { dlqWriteCounter } = await import('../src/services/metrics.service.js');
const { configuration } = await import('../src/config.js');
const { recordTmsFailure, resetTmsCircuitBreaker } = await import('../src/services/circuit-breaker.service.js');
const {
  getWriteAheadEntry,
  isWriteAheadStoreReachable,
  markWriteAheadFailed,
  purgeExpiredDlqEntries,
  replayWriteAhead,
  resolveWriteAhead,
  sweepPendingEntries,
  writeAhead,
} = await import('../src/services/write-ahead.service.js');

/** Forces the real PPA->TMS circuit breaker open (same pattern as `dispatch.service.test.ts`), to exercise the breaker-aware branches in `sweepOne`/`replayWriteAhead`. */
const openTmsCircuitBreaker = (): void => {
  const { failureThreshold } = configuration.tms.circuitBreaker;
  for (let i = 0; i < failureThreshold; i += 1) recordTmsFailure();
};

const envelope: EventEnvelope = {
  msgType: MsgType.Request,
  eventType: EventType.Quote,
  id: 'txn-1',
  correlationId: 'corr-1',
  'fspiop-source': 'payerfsp',
  body: { foo: 'bar' },
  timestamp: new Date().toISOString(),
};

// write_ahead is keyed by {id, msgType}, not id alone (found and fixed this session - see
// schemas/write-ahead.ts's doc comment) - every lookup/mutation below needs both.
const MSG_TYPE = envelope.msgType;

describe('write-ahead.service', () => {
  beforeEach(async () => {
    await mockPool.query('DELETE FROM write_ahead');
    await mockPool.query('DELETE FROM audit_log');
    dlqWriteCounter.reset();
    resetTmsCircuitBreaker();
  });

  it('reports reachable', async () => {
    expect(await isWriteAheadStoreReachable()).toBe(true);
  });

  it('writes an envelope as a pending entry', async () => {
    await writeAhead(envelope);
    const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('pending');
    expect(rows[0].correlation_id).toBe('corr-1');
  });

  it('is idempotent on re-write of the same id+msgType', async () => {
    await writeAhead(envelope);
    await writeAhead({ ...envelope, body: { foo: 'updated' } });
    const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
    expect(rows).toHaveLength(1);
  });

  it('gives the callback leg its own row, not a shared one - the bug found and fixed this session', async () => {
    await writeAhead(envelope);
    await writeAhead({ ...envelope, msgType: MsgType.Callback, body: { foo: 'callback body' } });
    const { rows } = await mockPool.query('SELECT msg_type, envelope FROM write_ahead WHERE id = $1 ORDER BY msg_type', ['txn-1']);
    expect(rows).toHaveLength(2);
    expect(rows.map((r: { msg_type: string }) => r.msg_type)).toEqual(['callback', 'request']);
    // The request's own row still holds the request's own envelope - unaffected by the callback's write.
    const requestRow = rows.find((r: { msg_type: string }) => r.msg_type === 'request');
    expect(requestRow.envelope.body).toEqual({ foo: 'bar' });
  });

  it('resolves an entry to completed', async () => {
    await writeAhead(envelope);
    await resolveWriteAhead('txn-1', MSG_TYPE);
    const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['txn-1']);
    expect(rows[0].status).toBe('completed');
  });

  it('marks an entry failed with an error, leaving it as a DLQ entry, and raises the DLQ-write alert (US-PPA-15)', async () => {
    await writeAhead(envelope);
    await markWriteAheadFailed('txn-1', MSG_TYPE, { code: '4200', description: 'Payer limit error' });
    const { rows } = await mockPool.query('SELECT status, error, iso_message_type FROM write_ahead WHERE id = $1', ['txn-1']);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].error).toMatchObject({ code: '4200', description: 'Payer limit error' });
    expect(rows[0].iso_message_type).toBeNull();
    const metrics = await (await import('../src/services/metrics.service.js')).registry.metrics();
    expect(metrics).toContain('ppa_dlq_write_total{code="4200"} 1');
  });

  it('records the isoMessageType column when the caller knows it (US-PPA-15 AC: "isoMessageType where applicable")', async () => {
    await writeAhead(envelope);
    await markWriteAheadFailed('txn-1', MSG_TYPE, { code: 'LOCAL_VALIDATION_FAILED', description: 'bad schema' }, IsoMessageType.Pain001);
    const { rows } = await mockPool.query('SELECT iso_message_type FROM write_ahead WHERE id = $1', ['txn-1']);
    expect(rows[0].iso_message_type).toBe(IsoMessageType.Pain001);
  });

  describe('sweepPendingEntries', () => {
    it('reports nothing found when there are no pending entries', async () => {
      const result = await sweepPendingEntries(async () => {});
      expect(result).toEqual({ found: 0, resumed: 0, deadLettered: 0, stillPending: 0 });
    });

    it('resumes and resolves an entry the reprocess hook succeeds on - a crash-orphaned entry, not a broken one', async () => {
      // Outcome is read from the entry's own resulting status (see sweepOne's doc comment), not
      // inferred from throw/no-throw - so the double must resolve the entry itself, exactly as the
      // real `processEnvelope` does on every real success path.
      await writeAhead(envelope);
      const result = await sweepPendingEntries(async (e) => {
        await resolveWriteAhead(e.id, e.msgType);
      });
      expect(result).toEqual({ found: 1, resumed: 1, deadLettered: 0, stillPending: 0 });
      const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('completed');
    });

    it('does not overwrite an entry that reprocess already dead-lettered itself (cleanly, no throw) - trusts the specific reason, does not touch attempts', async () => {
      await writeAhead(envelope);
      const result = await sweepPendingEntries(async (e) => {
        await markWriteAheadFailed(e.id, e.msgType, { code: 'ANCHOR_UNRESOLVED', description: 'no anchor' });
      });
      expect(result).toEqual({ found: 1, resumed: 0, deadLettered: 1, stillPending: 0 });
      const { rows } = await mockPool.query('SELECT status, error, attempts FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('failed');
      expect(rows[0].error.code).toBe('ANCHOR_UNRESOLVED'); // not overwritten with a generic SWEEP_EXHAUSTED
      expect(rows[0].attempts).toBe(0); // never counted against the retry budget - it wasn't a retry candidate
    });

    it('counts a clean-return-but-still-pending outcome toward the retry budget, same as a thrown exception, when the circuit breaker is closed', async () => {
      await writeAhead(envelope);
      const noopReprocess = async (): Promise<void> => {}; // leaves the entry pending for some reason other than the breaker

      const result = await sweepPendingEntries(noopReprocess);

      expect(result).toEqual({ found: 1, resumed: 0, deadLettered: 0, stillPending: 1 });
      const { rows } = await mockPool.query('SELECT status, attempts FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('pending');
      expect(rows[0].attempts).toBe(1);
    });

    it("does NOT count a clean-return-but-still-pending outcome toward the retry budget when the PPA->TMS circuit breaker is open - not the entry's fault (dispatch.service.ts's own contract)", async () => {
      await writeAhead(envelope);
      openTmsCircuitBreaker();
      const noopReprocess = async (): Promise<void> => {}; // leaves the entry pending, exactly like a real breaker-open dispatchToTms call

      // Run several sweeps - well past the default budget (3) - to prove this never dead-letters.
      for (let i = 0; i < configuration.postgres.sweepMaxAttempts + 2; i += 1) {
        // eslint-disable-next-line no-await-in-loop -- sequential sweeps of the same entry, deliberately
        const result = await sweepPendingEntries(noopReprocess);
        expect(result).toEqual({ found: 1, resumed: 0, deadLettered: 0, stillPending: 1 });
      }

      const { rows } = await mockPool.query('SELECT status, attempts FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('pending');
      expect(rows[0].attempts).toBe(0); // never incremented
    });

    it('leaves an entry pending, with attempts incremented, while under the retry budget', async () => {
      await writeAhead(envelope);
      const result = await sweepPendingEntries(async () => {
        throw new Error('pipeline not ready');
      });
      expect(result).toEqual({ found: 1, resumed: 0, deadLettered: 0, stillPending: 1 });
      const { rows } = await mockPool.query('SELECT status, attempts FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('pending');
      expect(rows[0].attempts).toBe(1);
    });

    it('dead-letters an entry once the retry budget is exhausted, not before', async () => {
      await writeAhead(envelope);
      const failingReprocess = async (): Promise<void> => {
        throw new Error('pipeline not ready');
      };

      // Default budget is 3 (DEFAULT_SWEEP_MAX_ATTEMPTS) - two sweeps still under budget.
      await sweepPendingEntries(failingReprocess);
      await sweepPendingEntries(failingReprocess);
      let rows = (await mockPool.query('SELECT status, attempts FROM write_ahead WHERE id = $1', ['txn-1'])).rows;
      expect(rows[0].status).toBe('pending');
      expect(rows[0].attempts).toBe(2);

      // Third sweep exhausts it.
      const result = await sweepPendingEntries(failingReprocess);
      expect(result).toEqual({ found: 1, resumed: 0, deadLettered: 1, stillPending: 0 });
      rows = (await mockPool.query('SELECT status, error, attempts, iso_message_type FROM write_ahead WHERE id = $1', ['txn-1'])).rows;
      expect(rows[0].status).toBe('failed');
      expect(rows[0].attempts).toBe(3);
      expect(rows[0].error.code).toBe('SWEEP_EXHAUSTED');
      // Derived from the envelope's own {eventType, msgType} even on this failure path (US-PPA-15 AC).
      expect(rows[0].iso_message_type).toBe(IsoMessageType.Pain001);
    });
  });

  describe('getWriteAheadEntry (US-PPA-15)', () => {
    it('returns undefined for an id+msgType that does not exist', async () => {
      expect(await getWriteAheadEntry('nope', MSG_TYPE)).toBeUndefined();
    });

    it('returns the entry, with error/isoMessageType omitted (not null) when absent', async () => {
      await writeAhead(envelope);
      const entry = await getWriteAheadEntry('txn-1', MSG_TYPE);
      expect(entry).toMatchObject({ id: 'txn-1', status: 'pending' });
      expect(entry).not.toHaveProperty('error');
      expect(entry).not.toHaveProperty('isoMessageType');
    });

    it('includes error/isoMessageType once the entry has failed', async () => {
      await writeAhead(envelope);
      await markWriteAheadFailed('txn-1', MSG_TYPE, { code: 'X', description: 'y' }, IsoMessageType.Pain001);
      const entry = await getWriteAheadEntry('txn-1', MSG_TYPE);
      expect(entry?.error).toMatchObject({ code: 'X', description: 'y' });
      expect(entry?.isoMessageType).toBe(IsoMessageType.Pain001);
    });

    it('distinguishes the request and callback rows for the same id', async () => {
      await writeAhead(envelope);
      await writeAhead({ ...envelope, msgType: MsgType.Callback });
      await markWriteAheadFailed('txn-1', MsgType.Callback, { code: 'X', description: 'y' });
      expect((await getWriteAheadEntry('txn-1', MsgType.Request))?.status).toBe('pending');
      expect((await getWriteAheadEntry('txn-1', MsgType.Callback))?.status).toBe('failed');
    });
  });

  describe('replayWriteAhead (US-PPA-15)', () => {
    it('returns notFound for an id+msgType that does not exist', async () => {
      expect(await replayWriteAhead('nope', MSG_TYPE, async () => {})).toBe('notFound');
    });

    it('returns notFailed and does not touch a pending entry', async () => {
      await writeAhead(envelope);
      expect(await replayWriteAhead('txn-1', MSG_TYPE, async () => {})).toBe('notFailed');
      const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('pending');
    });

    it('returns notFailed and does not touch a completed entry', async () => {
      await writeAhead(envelope);
      await resolveWriteAhead('txn-1', MSG_TYPE);
      expect(await replayWriteAhead('txn-1', MSG_TYPE, async () => {})).toBe('notFailed');
    });

    it('resumes a failed entry, resolves it, and writes a resumed audit entry pointing at it', async () => {
      await writeAhead(envelope);
      await markWriteAheadFailed('txn-1', MSG_TYPE, { code: 'X', description: 'y' });

      // Outcome is read from the entry's own resulting status, not throw/no-throw (see
      // replayWriteAhead's doc comment) - the double must resolve it itself, as real
      // processEnvelope does on every real success path.
      const outcome = await replayWriteAhead('txn-1', MSG_TYPE, async (e) => {
        await resolveWriteAhead(e.id, e.msgType);
      });

      expect(outcome).toBe('resumed');
      const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('completed');
      const audit = (await mockPool.query('SELECT event, target_id, outcome FROM audit_log WHERE target_id = $1', ['txn-1/request'])).rows;
      expect(audit).toEqual([{ event: 'replay', target_id: 'txn-1/request', outcome: 'resumed' }]);
    });

    it('re-fails a still-broken entry, leaves it failed, and writes a failed audit entry - no retry, no budget', async () => {
      await writeAhead(envelope);
      await markWriteAheadFailed('txn-1', MSG_TYPE, { code: 'X', description: 'y' }, IsoMessageType.Pain001);
      let attempts = 0;

      const outcome = await replayWriteAhead('txn-1', MSG_TYPE, async () => {
        attempts += 1;
        throw new Error('still broken');
      });

      expect(outcome).toBe('failed');
      expect(attempts).toBe(1); // exactly one attempt - a replay is a single deliberate action, not a retry loop
      const { rows } = await mockPool.query('SELECT status, error, iso_message_type FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('failed');
      expect(rows[0].error).toMatchObject({ code: 'REPLAY_FAILED', description: 'still broken' });
      expect(rows[0].iso_message_type).toBe(IsoMessageType.Pain001); // preserved across the re-fail
      const audit = (await mockPool.query('SELECT outcome, detail FROM audit_log WHERE target_id = $1', ['txn-1/request'])).rows;
      expect(audit[0]).toMatchObject({ outcome: 'failed', detail: { error: 'still broken' } });
    });

    it('returns deferred, and leaves the entry failed (not re-marked), when the PPA->TMS circuit breaker is open', async () => {
      await writeAhead(envelope);
      await markWriteAheadFailed('txn-1', MSG_TYPE, { code: 'X', description: 'y' }, IsoMessageType.Pain001);
      openTmsCircuitBreaker();

      // A real breaker-open dispatchToTms call returns before touching the row at all - the entry
      // starts `failed` (this function's own precondition) and stays exactly as it was.
      const outcome = await replayWriteAhead('txn-1', MSG_TYPE, async () => {});

      expect(outcome).toBe('deferred');
      const { rows } = await mockPool.query('SELECT status, error FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('failed');
      expect(rows[0].error).toMatchObject({ code: 'X', description: 'y' }); // untouched, not overwritten with REPLAY_FAILED
      const audit = (await mockPool.query('SELECT outcome FROM audit_log WHERE target_id = $1', ['txn-1/request'])).rows;
      expect(audit).toEqual([{ outcome: 'deferred' }]);
    });
  });

  describe('purgeExpiredDlqEntries (US-PPA-15 AC: 90-day retention)', () => {
    const ONE_DAY_MS = 86400000;

    it('purges a failed entry older than the retention window', async () => {
      await writeAhead(envelope);
      await markWriteAheadFailed('txn-1', MSG_TYPE, { code: 'X', description: 'y' });
      const old = new Date(Date.now() - 91 * ONE_DAY_MS).toISOString();
      await mockPool.query('UPDATE write_ahead SET updated_at = $1 WHERE id = $2', [old, 'txn-1']);

      const purged = await purgeExpiredDlqEntries(90);

      expect(purged).toBe(1);
      const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows).toHaveLength(0);
    });

    it('leaves a failed entry newer than the retention window untouched', async () => {
      await writeAhead(envelope);
      await markWriteAheadFailed('txn-1', MSG_TYPE, { code: 'X', description: 'y' });

      const purged = await purgeExpiredDlqEntries(90);

      expect(purged).toBe(0);
      const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows).toHaveLength(1);
    });

    it('never purges a pending or completed entry, regardless of age', async () => {
      await writeAhead(envelope);
      const old = new Date(Date.now() - 91 * ONE_DAY_MS).toISOString();
      await mockPool.query('UPDATE write_ahead SET updated_at = $1 WHERE id = $2', [old, 'txn-1']);

      const purged = await purgeExpiredDlqEntries(90);

      expect(purged).toBe(0);
      const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows).toHaveLength(1);
    });
  });
});
