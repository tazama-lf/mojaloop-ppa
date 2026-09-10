import { getPool } from '../clients/postgres.js';
import type { IsoMessageType } from '../interfaces/classification.js';

const CLAIMED = 1;

/**
 * US-PPA-04: atomic check-and-set on `{id}:{isoMessageType}`, claimed
 * immediately around a trigger's actual send to TMS (US-PPA-13) - not
 * before translation. The claim represents delivery, not intent to
 * process: FSD §6.6 frames this set as existing "to avoid inserting
 * duplicate transaction history into Tazama's graph" on a resend, which
 * only makes sense keyed to the send itself. Claiming any earlier would let
 * a crash between the claim and a not-yet-attempted send get silently
 * swallowed as a false duplicate on the next retry - see the addendum in
 * `pipeline.service.ts`'s doc comment. `ON CONFLICT DO NOTHING` + checking
 * whether a row actually landed is the atomic primitive (AC) - Postgres
 * serializes concurrent inserts on the same primary key itself, so two
 * replicas racing the same pair resolve to exactly one `true` and one
 * `false`, with no separate read-then-write and no additional locking
 * needed.
 */
export async function claimTriggerOnce(id: string, isoMessageType: IsoMessageType): Promise<boolean> {
  const { rowCount } = await getPool().query('INSERT INTO processed_pairs (id, iso_message_type) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
    id,
    isoMessageType,
  ]);
  return rowCount === CLAIMED;
}
