import { scanAtRiskCorrelations } from '../clients/cache.js';
import { configuration } from '../config.js';
import { loggerService } from '../logger.js';
import { getParkedCorrelation, parkCorrelationState, purgeExpiredParkedCorrelations } from './parked-correlation.service.js';

const NO_PARKED = 0;
const ONE_PARKED = 1;

/**
 * US-PPA-16: parks every at-risk, not-yet-parked leg `scanAtRiskCorrelations`
 * finds. Skips a leg that's already parked - `getParkedCorrelation` is
 * checked first so a leg sitting in the threshold window across several
 * scan cycles (it's still there until ValKey's TTL actually lapses or
 * `dispatchToTms` clears it) doesn't re-write the row or re-raise the
 * informational alert on every single cycle.
 */
export async function parkAtRiskCorrelations(thresholdSeconds: number = configuration.cache.parkThresholdSeconds): Promise<number> {
  const atRisk = await scanAtRiskCorrelations(thresholdSeconds);
  let parked = NO_PARKED;
  for (const leg of atRisk) {
    // eslint-disable-next-line no-await-in-loop -- each leg's "already parked?" check and park write are sequential by nature, and this runs on a slow background scan, not a hot path
    const alreadyParked = await getParkedCorrelation(leg.anchor);
    if (alreadyParked !== undefined) continue;
    // eslint-disable-next-line no-await-in-loop -- see above
    await parkCorrelationState(leg.state);
    parked += ONE_PARKED;
  }
  return parked;
}

let parkTimer: NodeJS.Timeout | undefined;

/**
 * No external job scheduler exists in this codebase - a simple in-process
 * interval timer, same operational-choice reasoning as US-PPA-15's DLQ
 * purge scheduler. `unref()` so a lone pending timer never keeps the
 * process alive on its own during shutdown.
 */
/* istanbul ignore next -- real interval wiring, exercised via a real boot; `parkAtRiskCorrelations` itself is unit-tested directly */
export function startCorrelationParkScheduler(): void {
  if (parkTimer !== undefined) return;
  parkTimer = setInterval(() => {
    parkAtRiskCorrelations()
      .then((parked) => {
        if (parked > NO_PARKED) {
          loggerService.log(
            `Correlation TTL monitor: parked ${parked} at-risk leg${parked === ONE_PARKED ? '' : 's'}`,
            'correlationParkScheduler',
          );
        }
      })
      .catch((err: unknown) => {
        loggerService.error('Correlation TTL park scan failed', err, 'correlationParkScheduler');
      });
  }, configuration.cache.parkScanIntervalMs);
  parkTimer.unref();
}

/* istanbul ignore next -- paired with startCorrelationParkScheduler above */
export function stopCorrelationParkScheduler(): void {
  if (parkTimer !== undefined) {
    clearInterval(parkTimer);
    parkTimer = undefined;
  }
}

let parkedPurgeTimer: NodeJS.Timeout | undefined;

/**
 * US-PPA-16 AC: "the effective correlation lifetime extends to the DLQ's
 * 90-day retention" - a parked leg that never gets resolved (genuinely
 * abandoned, not a race) needs the same retention/purge treatment as a real
 * DLQ entry, or it sits in `parked_correlation` forever with no alert and no
 * operator visibility. Reuses `configuration.dlq.purgeIntervalMs` (the same
 * cadence US-PPA-15's DLQ purge scheduler already runs on) rather than a
 * separate interval - a 90-day retention window doesn't need its own,
 * more-frequent check cadence.
 */
/* istanbul ignore next -- real interval wiring, exercised via a real boot; `purgeExpiredParkedCorrelations` itself is unit-tested directly */
export function startParkedCorrelationPurgeScheduler(): void {
  if (parkedPurgeTimer !== undefined) return;
  parkedPurgeTimer = setInterval(() => {
    purgeExpiredParkedCorrelations()
      .then((purged) => {
        if (purged > NO_PARKED) {
          loggerService.log(
            `Parked-correlation purge: removed ${purged} entr${purged === ONE_PARKED ? 'y' : 'ies'} older than ${configuration.dlq.retentionDays} days`,
            'parkedCorrelationPurgeScheduler',
          );
        }
      })
      .catch((err: unknown) => {
        loggerService.error('Parked-correlation purge failed', err, 'parkedCorrelationPurgeScheduler');
      });
  }, configuration.dlq.purgeIntervalMs);
  parkedPurgeTimer.unref();
}

/* istanbul ignore next -- paired with startParkedCorrelationPurgeScheduler above */
export function stopParkedCorrelationPurgeScheduler(): void {
  if (parkedPurgeTimer !== undefined) {
    clearInterval(parkedPurgeTimer);
    parkedPurgeTimer = undefined;
  }
}
