import { getPool } from '../clients/postgres.js';
import type { IsoMessageType } from '../interfaces/classification.js';

const CLAIMED = 1;

/**
 * US-PPA-04: atomic check-and-set on `{id}:{isoMessageType}` before
 * translating a trigger event. `ON CONFLICT DO NOTHING` + checking whether a
 * row actually landed is the atomic primitive (AC) - Postgres serializes
 * concurrent inserts on the same primary key itself, so two replicas racing
 * the same pair resolve to exactly one `true` and one `false`, with no
 * separate read-then-write and no additional locking needed.
 */
export async function claimTriggerOnce(id: string, isoMessageType: IsoMessageType): Promise<boolean> {
  const { rowCount } = await getPool().query('INSERT INTO processed_pairs (id, iso_message_type) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
    id,
    isoMessageType,
  ]);
  return rowCount === CLAIMED;
}
