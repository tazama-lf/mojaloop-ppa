import { beforeEach, describe, expect, it } from '@jest/globals';

// Short, deterministic thresholds for this test file - set before the config
// module (and everything that transitively imports it) is ever loaded, since
// `config.ts` resolves from `process.env` once at import time.
process.env.TMS_BREAKER_FAILURE_THRESHOLD = '3';
process.env.TMS_BREAKER_RESET_INTERVAL_MS = '50';

const { isTmsCircuitOpen, recordTmsFailure, recordTmsSuccess, resetTmsCircuitBreaker } =
  await import('../src/services/circuit-breaker.service.js');

const sleep = async (ms: number): Promise<void> => await new Promise((resolve) => setTimeout(resolve, ms));

describe('circuit-breaker.service (US-PPA-13)', () => {
  beforeEach(() => {
    resetTmsCircuitBreaker();
  });

  it('starts closed', () => {
    expect(isTmsCircuitOpen()).toBe(false);
  });

  it('stays closed below the failure threshold', () => {
    recordTmsFailure();
    recordTmsFailure();
    expect(isTmsCircuitOpen()).toBe(false);
  });

  it('trips open once the threshold is reached', () => {
    recordTmsFailure();
    recordTmsFailure();
    recordTmsFailure();
    expect(isTmsCircuitOpen()).toBe(true);
  });

  it('a success resets the failure count - a near-miss does not carry over toward a later trip', () => {
    recordTmsFailure();
    recordTmsFailure();
    recordTmsSuccess();
    recordTmsFailure();
    recordTmsFailure();
    expect(isTmsCircuitOpen()).toBe(false); // only 2 consecutive failures since the reset, threshold is 3
  });

  it('closes immediately on a success, even while open', () => {
    recordTmsFailure();
    recordTmsFailure();
    recordTmsFailure();
    expect(isTmsCircuitOpen()).toBe(true);
    recordTmsSuccess();
    expect(isTmsCircuitOpen()).toBe(false);
  });

  it('stays open before the reset interval elapses', async () => {
    recordTmsFailure();
    recordTmsFailure();
    recordTmsFailure();
    await sleep(10);
    expect(isTmsCircuitOpen()).toBe(true);
  });

  it('allows exactly one half-open probe through once the reset interval elapses', async () => {
    recordTmsFailure();
    recordTmsFailure();
    recordTmsFailure();
    await sleep(60);
    expect(isTmsCircuitOpen()).toBe(false); // the probe itself is let through
  });

  it('a failed half-open probe re-opens the breaker immediately, without needing a fresh full threshold', async () => {
    recordTmsFailure();
    recordTmsFailure();
    recordTmsFailure();
    await sleep(60);
    expect(isTmsCircuitOpen()).toBe(false); // transitions to half-open, probe allowed
    recordTmsFailure(); // the probe itself failed
    expect(isTmsCircuitOpen()).toBe(true);
  });

  it('a successful half-open probe closes the breaker', async () => {
    recordTmsFailure();
    recordTmsFailure();
    recordTmsFailure();
    await sleep(60);
    expect(isTmsCircuitOpen()).toBe(false);
    recordTmsSuccess();
    expect(isTmsCircuitOpen()).toBe(false);
    // Confirm it's genuinely closed, not just still mid-probe - a fresh full threshold is needed to trip it again.
    recordTmsFailure();
    recordTmsFailure();
    expect(isTmsCircuitOpen()).toBe(false);
  });
});
