import type { IsoMessageType } from './classification.js';
import type { EventEnvelope } from './event-envelope.js';

/**
 * PPA's write-ahead/DLQ store (FSD §4.7) - one store, two write paths:
 * written here on receipt before the MLA ack, resolved on pipeline success,
 * or left as a DLQ entry on failure.
 */
export enum WriteAheadStatus {
  Pending = 'pending',
  Completed = 'completed',
  Failed = 'failed',
}

export interface WriteAheadEntry {
  id: string;
  correlationId: string;
  eventType: string;
  msgType: string;
  envelope: EventEnvelope;
  status: WriteAheadStatus;
  error?: { code: string; description: string };
  /** Auto-resume attempts by the startup sweep (US-PPA-02 addendum) - distinct from TMS delivery retries (US-PPA-13), which are a later epic's concern. */
  attempts: number;
  /** US-PPA-15 AC: "the isoMessageType where applicable" - absent when the trigger was never determined (e.g. `ANCHOR_UNRESOLVED`). */
  isoMessageType?: IsoMessageType;
  createdAt: string;
  updatedAt: string;
}

export interface WriteAheadStore {
  /** Step-1 gate (US-PPA-02 AC #1): reachability check before any other processing. */
  isReachable: () => Promise<boolean>;
  /** Atomic insert on receipt, before the MLA ack (US-PPA-02 AC #2/#3). */
  write: (envelope: EventEnvelope) => Promise<void>;
  /** Clears/marks-complete on reaching pipeline step 9 successfully. `msgType` disambiguates the row - `id` alone is not unique, see `schemas/write-ahead.ts`'s doc comment. */
  resolve: (id: string, msgType: string) => Promise<void>;
  /** Marks failed and leaves the entry as a DLQ entry on dead-letter. `isoMessageType` is recorded when the caller knows it (US-PPA-15 AC). */
  markFailed: (id: string, msgType: string, error: { code: string; description: string }, isoMessageType?: IsoMessageType) => Promise<void>;
}

/**
 * Operator-triggered replay (US-PPA-15) - distinct outcomes for the route
 * handler to map to distinct HTTP statuses: `notFound` (no such entry) and
 * `notFailed` (exists, but isn't a DLQ entry - replaying a `pending` entry
 * would race the startup sweep, replaying a `completed` one makes no sense)
 * are both refusals, not failures of the replay attempt itself. `deferred`
 * (found in this session's circuit-breaker-open fix) is also not a failure -
 * the entry was left `pending`, not re-dead-lettered, because the PPA->TMS
 * circuit breaker was open, not because anything about the entry is wrong.
 */
export type ReplayOutcome = 'resumed' | 'failed' | 'notFound' | 'notFailed' | 'deferred';

/**
 * Startup sweep result (US-PPA-02 addendum): a crash-orphaned `pending`
 * entry means "the message was fine, PPA just died mid-flight" - not "this
 * message is broken." Auto-resume it, bounded by a retry budget so a
 * genuinely poisonous entry still converges to the DLQ (US-PPA-15) instead
 * of retrying forever - mirroring the retry-then-dead-letter pattern
 * US-PPA-13 already applies to TMS delivery.
 */
export interface WriteAheadSweepResult {
  /** Entries the sweep found in `pending` status. */
  found: number;
  /** Reprocessed successfully and resolved. */
  resumed: number;
  /** Retry budget exhausted this sweep - moved to `failed` (DLQ, alerted). */
  deadLettered: number;
  /** Still under budget, still pending - eligible for the next sweep. */
  stillPending: number;
}
