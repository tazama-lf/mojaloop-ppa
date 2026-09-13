import { configuration } from '../config.js';
import { loggerService } from '../logger.js';
import { tmsCircuitBreakerStateGauge } from './metrics.service.js';

/**
 * PPA -> TMS circuit breaker (US-PPA-13, FSD §6.6/§9.5). Process-local state
 * - "each PPA replica tracks its own", the same convention already used for
 * `metrics.service.ts`'s other counters (Prometheus sums across replicas at
 * scrape time). Not a background poller: the classic three-state machine is
 * driven entirely by real send attempts - `isOpen` itself performs the
 * open -> half-open transition once `resetIntervalMs` has elapsed, letting
 * exactly the next attempt through as the health probe, rather than running
 * a separate timer. A single Node event loop means no call here is ever
 * interleaved mid-function, so this plain module-level state is safe
 * without additional locking.
 */

type BreakerState = 'closed' | 'open' | 'half-open';

const GAUGE_VALUE: Readonly<Record<BreakerState, number>> = { closed: 0, 'half-open': 1, open: 2 };
const NO_FAILURES = 0;
const ONE_FAILURE = 1;

let state: BreakerState = 'closed';
let consecutiveFailures = NO_FAILURES;
let openedAt: number | undefined;

function transitionTo(next: BreakerState): void {
  if (state === next) return;
  state = next;
  tmsCircuitBreakerStateGauge.set(GAUGE_VALUE[next]);
  loggerService.log(`PPA->TMS circuit breaker transitioned to ${next}`, 'circuit-breaker.service');
}

/** True while new sends should be refused - also performs the open -> half-open transition once the reset interval has elapsed. */
export function isTmsCircuitOpen(): boolean {
  if (state !== 'open') return false;
  if (openedAt !== undefined && Date.now() - openedAt >= configuration.tms.circuitBreaker.resetIntervalMs) {
    transitionTo('half-open');
    return false; // let exactly this one attempt through as the probe
  }
  return true;
}

/** A successful TMS call - closes the breaker (from any state) and resets the failure count. */
export function recordTmsSuccess(): void {
  consecutiveFailures = NO_FAILURES;
  transitionTo('closed');
}

/** A 5xx/timeout TMS call. A failure while half-open re-opens immediately (the probe failed) rather than requiring a fresh full threshold. */
export function recordTmsFailure(): void {
  if (state === 'half-open') {
    consecutiveFailures = configuration.tms.circuitBreaker.failureThreshold;
    openedAt = Date.now();
    transitionTo('open');
    return;
  }
  if (state === 'open') return; // already tripped, nothing new to count

  consecutiveFailures += ONE_FAILURE;
  if (consecutiveFailures >= configuration.tms.circuitBreaker.failureThreshold) {
    openedAt = Date.now();
    transitionTo('open');
  }
}

/** Test-only reset - real callers never need to force the breaker back to a known state. */
export function resetTmsCircuitBreaker(): void {
  state = 'closed';
  consecutiveFailures = NO_FAILURES;
  openedAt = undefined;
  tmsCircuitBreakerStateGauge.set(GAUGE_VALUE.closed);
}
