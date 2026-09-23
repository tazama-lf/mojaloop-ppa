import { getState } from '../clients/cache.js';
import { resolveWriteAhead } from './write-ahead.service.js';
import { recordDomesticQuoteDiscarded, recordDomesticTransferDiscarded } from './metrics.service.js';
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

/**
 * Cross-cutting pain mapping pass, FSD-owner-confirmed: `EqvtAmt` is
 * schema-required on pain.001/pain.013, but a domestic-currency quote (no
 * FX leg) never gets one - FSD §6.4.6 expects that, not a degraded send.
 * Rather than defaulting `EqvtAmt` to a fabricated rate of 1 (the rejected
 * alternative), a QUOTE trigger with no cached FX-quote state is discarded
 * here, before mapping - the same immediate, no-retry discrimination shape
 * as `discriminateTransfer` above, reusing the same `isCrossBorder` check
 * (an FXQUOTE enriches under the *same* anchor regardless of which stage
 * triggered - US-PPA-06).
 *
 * Same caveat as `discriminateTransfer`: no retry on a cache miss, so a
 * genuine race (the QUOTE arriving before its own FXQUOTE) is
 * indistinguishable from "no FX leg at all" and gets discarded too - the
 * same class of race US-PPA-17 solved for the transfer stage, not solved
 * here (out of scope for this pass, flagged in the README).
 *
 * Takes `anchor` and `envelopeId` as two separate parameters, unlike
 * `discriminateTransfer` above taking one - for TRANSFER, `envelope.id` IS
 * the anchor by definition (`classification.service.ts`), so that
 * function's single `anchor` parameter is also correct as the write-ahead
 * row's own id. That's not true for QUOTE: the anchor is `transactionId`
 * (needed to look up the cached FX-quote state), but the write-ahead row
 * this call must resolve/count is keyed by the QUOTE event's own `id`
 * (`quoteId`) - a genuinely different value. Found and fixed in review:
 * an earlier version of this function copied `discriminateTransfer`'s
 * single-`anchor` shape and resolved the wrong row (the anchor's, which
 * usually doesn't exist), leaving the real one stuck `pending` forever.
 */
export async function discriminateQuote(anchor: string, envelopeId: string, msgType: string): Promise<DiscriminationOutcome> {
  const state = await getState(anchor);
  if (isCrossBorder(state)) return 'cross-border';

  recordDomesticQuoteDiscarded();
  await resolveWriteAhead(envelopeId, msgType);
  loggerService.log(
    `QUOTE ${envelopeId} (anchor ${anchor}) discarded as domestic - no FX-quote state, EqvtAmt is not schema-buildable (FSD §6.4.6)`,
    'discriminateQuote',
  );
  return 'domestic';
}
