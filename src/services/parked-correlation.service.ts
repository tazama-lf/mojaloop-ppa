import { getPool } from '../clients/postgres.js';
import { configuration } from '../config.js';
import type { TransactionState } from '../interfaces/correlation.js';
import { loggerService } from '../logger.js';
import { recordCorrelationParked } from './metrics.service.js';

const FIRST_ROW = 0;
const NO_ROWS = 0;
const MS_PER_DAY = 86400000;

interface ParkedRow {
  state: TransactionState;
}

/**
 * US-PPA-16's parked-correlation store (see `schemas/parked-correlation.ts`
 * for why this is its own table). `parkCorrelationState` is idempotent
 * (upsert by anchor) so a repeated TTL-monitor scan of the same still-close-
 * to-expiry leg never fails - `correlation-park.service.ts` is the one that
 * decides whether to call it again at all (it doesn't, once already parked,
 * so the AC's informational alert fires once per leg, not once per scan).
 */
export async function parkCorrelationState(state: TransactionState): Promise<void> {
  await getPool().query(
    `INSERT INTO parked_correlation (anchor, correlation_id, state)
     VALUES ($1, $2, $3)
     ON CONFLICT (anchor) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
    [state.key, state.correlationId, JSON.stringify(state)],
  );
  recordCorrelationParked();
  const ids = state.pacs008SentIds;
  loggerService.warn(
    `Callback timeout: no transfer fulfil before correlation TTL - transferId ${state.key}, EndToEndId ${ids?.endToEndId ?? 'none'}, InstrId ${ids?.instrId ?? 'none'}; parked for late arrival`,
    'parkCorrelationState',
  );
}

/** Late-arrival lookup (US-PPA-16 AC) - `undefined` if nothing was ever parked for this anchor. */
export async function getParkedCorrelation(anchor: string): Promise<TransactionState | undefined> {
  const { rows } = await getPool().query<ParkedRow>('SELECT state FROM parked_correlation WHERE anchor = $1', [anchor]);
  return rows[FIRST_ROW]?.state;
}

/** Cleanup once a leg genuinely completes (pacs.002 sent) - mirrors `clients/cache.ts`'s `clearState`, so a resolved leg doesn't linger until the 90-day purge. A no-op if nothing was ever parked for this anchor. */
export async function deleteParkedCorrelation(anchor: string): Promise<void> {
  await getPool().query('DELETE FROM parked_correlation WHERE anchor = $1', [anchor]);
}

/**
 * US-PPA-16 AC: "the effective correlation lifetime extends to the DLQ's
 * 90-day retention (not just ValKey's short TTL)" - a parked leg whose late
 * event genuinely never arrives (not a race, an actual permanent loss) must
 * not sit in `parked_correlation` forever; it needs the same retention this
 * AC ties it to. Reuses `configuration.dlq.retentionDays` rather than a
 * second, separate retention number - one 90-day policy, not two to keep in
 * sync. Purges by `updated_at`, same column US-PPA-15's `purgeExpiredDlqEntries`
 * ages `write_ahead` rows on - a leg's `updated_at` only moves forward when
 * it's re-parked (still at risk) or cleaned up on success (row gone
 * entirely), so an untouched row's age here really does mean "genuinely
 * abandoned," not "still active but quiet."
 */
export async function purgeExpiredParkedCorrelations(retentionDays: number = configuration.dlq.retentionDays): Promise<number> {
  const cutoff = new Date(Date.now() - retentionDays * MS_PER_DAY).toISOString();
  const { rowCount } = await getPool().query('DELETE FROM parked_correlation WHERE updated_at < $1', [cutoff]);
  return rowCount ?? NO_ROWS;
}
