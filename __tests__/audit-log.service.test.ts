import { beforeEach, describe, expect, it } from '@jest/globals';
import { mockPool } from './helpers/postgres-mock.js';

const { writeAuditLog } = await import('../src/services/audit-log.service.js');

describe('audit-log.service (US-PPA-15)', () => {
  beforeEach(async () => {
    await mockPool.query('DELETE FROM audit_log');
  });

  it('writes an audit entry with the replay-of target id and outcome', async () => {
    await writeAuditLog('replay', 'transfer-1', 'resumed');
    const { rows } = await mockPool.query('SELECT event, target_id, outcome, detail FROM audit_log WHERE target_id = $1', ['transfer-1']);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ event: 'replay', target_id: 'transfer-1', outcome: 'resumed' });
    expect(rows[0].detail).toBeNull();
  });

  it('persists optional detail as JSON', async () => {
    await writeAuditLog('replay', 'transfer-2', 'failed', { error: 'still broken' });
    const { rows } = await mockPool.query('SELECT detail FROM audit_log WHERE target_id = $1', ['transfer-2']);
    expect(rows[0].detail).toMatchObject({ error: 'still broken' });
  });

  it('allows multiple audit entries for the same target id (repeated replays)', async () => {
    await writeAuditLog('replay', 'transfer-3', 'failed');
    await writeAuditLog('replay', 'transfer-3', 'resumed');
    const { rows } = await mockPool.query('SELECT outcome FROM audit_log WHERE target_id = $1 ORDER BY id ASC', ['transfer-3']);
    expect(rows.map((r: { outcome: string }) => r.outcome)).toEqual(['failed', 'resumed']);
  });
});
