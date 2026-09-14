import { getState } from '../clients/cache.js';
import { resolveWriteAhead } from './write-ahead.service.js';
import { recordDomesticTransferDiscarded } from './metrics.service.js';
import type { TransactionState } from '../interfaces/correlation.js';
import { loggerService } from '../logger.js';

/**
 * US-PPA-07: domestic vs. cross-border discrimination for TRANSFER trigger
 * events. Scoped to TRANSFER only - FXTRANSFER never trigger-classifies in
 * this codebase (`classification.service.ts`'s `classifyTrigger`), so it
 * never reaches this step; the story's own "[and FXTRANSFER]" bracket is a
 * known, already-flagged doc issue (review finding R-21), not something
 * this code needs to handle.
 *
 * `determiningTransferId` is read from the cached `fxTransfer` field
 * (top-level, per `classification.service.ts`'s confirmed field paths) -
 * not from the TRANSFER prepare's own body, which cannot carry it (FSD
 * §6.4.2 lists it only under FX Transfer's own carries).
 */
export function isCrossBorder(state: TransactionState): boolean {
  if (state.fxQuote !== undefined || state.fxQuoteCallback !== undefined) return true;
  const determiningTransferId = state.fxTransfer?.determiningTransferId;
  return typeof determiningTransferId === 'string' && determiningTransferId !== '';
}

export type DiscriminationOutcome = 'cross-border' | 'domestic';

/**
 * No retry on a cache miss here, deliberately: the AC's own "FX state
 * absent, determiningTransferId present" case is meant to proceed
 * immediately, degraded, not wait - mirroring the FSD's stance elsewhere
 * (§6.4.1) that waiting on Transfer prepare would destroy the
 * pre-settlement evaluation window.
 *
 * A domestic discard resolves the write-ahead entry (marks it `completed`)
 * rather than leaving it `pending` - it's a genuine terminal outcome, not a
 * failure. Leaving it `pending` would let the startup sweep (US-PPA-02
 * addendum) keep re-processing it on every restart and eventually
 * dead-letter it after exhausting its retry budget - directly violating the
 * AC's "no DLQ entry" requirement.
 */
export async function discriminateTransfer(anchor: string, msgType: string): Promise<DiscriminationOutcome> {
  const state = await getState(anchor);
  if (isCrossBorder(state)) return 'cross-border';

  recordDomesticTransferDiscarded();
  await resolveWriteAhead(anchor, msgType);
  loggerService.log(`TRANSFER ${anchor} discarded as domestic - no FX-quote state, no determiningTransferId`, 'discriminateTransfer');
  return 'domestic';
}
