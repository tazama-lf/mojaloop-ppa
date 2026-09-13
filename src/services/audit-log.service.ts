import { getPool } from '../clients/postgres.js';

/**
 * US-PPA-15's `replay-of` audit trail - see `schemas/audit-log.ts`'s doc
 * comment for why this is its own table, not a second `write_ahead` row.
 */
export async function writeAuditLog(event: string, targetId: string, outcome: string, detail?: Record<string, unknown>): Promise<void> {
  await getPool().query('INSERT INTO audit_log (event, target_id, outcome, detail) VALUES ($1, $2, $3, $4)', [
    event,
    targetId,
    outcome,
    detail === undefined ? null : JSON.stringify(detail),
  ]);
}
