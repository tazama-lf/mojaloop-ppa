import { beforeEach, describe, expect, it } from '@jest/globals';
import { mockPool } from './helpers/postgres-mock.js';
import { MsgType, EventType, type EventEnvelope } from '../src/interfaces/event-envelope.js';

const { isWriteAheadStoreReachable, markWriteAheadFailed, resolveWriteAhead, sweepPendingEntries, writeAhead } =
  await import('../src/services/write-ahead.service.js');

const envelope: EventEnvelope = {
  msgType: MsgType.Request,
  eventType: EventType.Quote,
  id: 'txn-1',
  correlationId: 'corr-1',
  'fspiop-source': 'payerfsp',
  body: { foo: 'bar' },
  timestamp: new Date().toISOString(),
};

describe('write-ahead.service', () => {
  beforeEach(async () => {
    await mockPool.query('DELETE FROM write_ahead');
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

  it('is idempotent on re-write of the same id', async () => {
    await writeAhead(envelope);
    await writeAhead({ ...envelope, body: { foo: 'updated' } });
    const { rows } = await mockPool.query('SELECT * FROM write_ahead WHERE id = $1', ['txn-1']);
    expect(rows).toHaveLength(1);
  });

  it('resolves an entry to completed', async () => {
    await writeAhead(envelope);
    await resolveWriteAhead('txn-1');
    const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['txn-1']);
    expect(rows[0].status).toBe('completed');
  });

  it('marks an entry failed with an error, leaving it as a DLQ entry', async () => {
    await writeAhead(envelope);
    await markWriteAheadFailed('txn-1', { code: '4200', description: 'Payer limit error' });
    const { rows } = await mockPool.query('SELECT status, error FROM write_ahead WHERE id = $1', ['txn-1']);
    expect(rows[0].status).toBe('failed');
    expect(rows[0].error).toMatchObject({ code: '4200', description: 'Payer limit error' });
  });

  describe('sweepPendingEntries', () => {
    it('reports nothing found when there are no pending entries', async () => {
      const result = await sweepPendingEntries(async () => {});
      expect(result).toEqual({ found: 0, resumed: 0, deadLettered: 0, stillPending: 0 });
    });

    it('resumes and resolves an entry the reprocess hook succeeds on - a crash-orphaned entry, not a broken one', async () => {
      await writeAhead(envelope);
      const result = await sweepPendingEntries(async () => {});
      expect(result).toEqual({ found: 1, resumed: 1, deadLettered: 0, stillPending: 0 });
      const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['txn-1']);
      expect(rows[0].status).toBe('completed');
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
      rows = (await mockPool.query('SELECT status, error, attempts FROM write_ahead WHERE id = $1', ['txn-1'])).rows;
      expect(rows[0].status).toBe('failed');
      expect(rows[0].attempts).toBe(3);
      expect(rows[0].error.code).toBe('SWEEP_EXHAUSTED');
    });
  });
});
