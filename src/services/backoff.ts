const FIRST_ATTEMPT = 1;
const EXPONENT_BASE = 2;
const JITTER_FACTOR = 0.5;

/**
 * Exponential backoff (attempt 1 -> baseDelayMs, attempt 2 -> 2x, attempt 3
 * -> 4x, ...) plus up to 50% extra jitter. Originally `dispatch.service.ts`'s
 * own local helper (US-PPA-13's PPA->TMS retry); extracted here so
 * `pipeline.service.ts`'s US-PPA-17 hold-and-retry can reuse the exact same
 * shape against the exact same `configuration.tms.retry` numbers, per that
 * story's own AC ("reusing the existing retry budget... not a separate
 * mechanism") - rather than a second, drifting copy of this formula.
 */
export function backoffWithJitter(baseDelayMs: number, attempt: number): number {
  const exponential = baseDelayMs * EXPONENT_BASE ** (attempt - FIRST_ATTEMPT);
  return exponential + Math.random() * exponential * JITTER_FACTOR;
}
