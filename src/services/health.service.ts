/**
 * Liveness/readiness checks (US-PPA-01).
 *
 * Readiness is scoped to instance-local conditions only: process up, config
 * loaded, write-ahead store reachable and writable. It must NOT check ValKey
 * or the TMS token chain - that's a deliberate part of the acceptance
 * criteria, not an oversight.
 */

import { isWriteAheadStoreReachable } from './write-ahead.service.js';
import type { ReadinessResult } from '../interfaces/health.js';

export const checkLiveness = (): boolean => true;

export const checkReadiness = async (): Promise<ReadinessResult> => {
  const writeAheadStore = await isWriteAheadStoreReachable();
  return {
    ready: writeAheadStore,
    checks: { writeAheadStore },
  };
};
