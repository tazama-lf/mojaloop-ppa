/**
 * Liveness/readiness checks (US-PPA-01).
 *
 * Readiness is scoped to instance-local conditions only: process up, config
 * loaded, write-ahead store reachable and writable. It must NOT check ValKey
 * or the TMS token chain - that's a deliberate part of the acceptance
 * criteria, not an oversight.
 */

import type { ReadinessResult } from '../interfaces/health.js';

// TODO(US-PPA-02): replace with a real check against the write-ahead store
// once it exists. Stubbed true for now so /health/ready is meaningful before
// that store lands.
const isWriteAheadStoreReachable = (): boolean => true;

export const checkLiveness = (): boolean => true;

export const checkReadiness = (): ReadinessResult => {
  const writeAheadStore = isWriteAheadStoreReachable();
  return {
    ready: writeAheadStore,
    checks: { writeAheadStore },
  };
};
