import { Counter, Gauge, Registry } from 'prom-client';

/**
 * Prometheus metrics (CCH's confirmed monitoring stack - System Deployment
 * IDD §10). A dedicated `Registry`, not `prom-client`'s global default -
 * keeps this module's metrics self-contained and trivially resettable in
 * tests without reaching into global state.
 *
 * Scoped to what US-PPA-07 actually needs right now (one counter), not a
 * speculative full metrics catalogue - add more `Counter`/`Gauge`
 * definitions here as later stories need them, registered against the same
 * `registry`.
 */
export const registry = new Registry();

/**
 * US-PPA-07 AC: "A counter metric is incremented" when a TRANSFER trigger is
 * discarded as domestic (Phase 1 out of scope) - not an error, not a DLQ
 * entry, just operational visibility that it happened. Each PPA replica
 * tracks its own count; Prometheus sums across replicas at scrape time, so
 * this is meaningful even though the value here is only ever one process's
 * local total.
 */
export const domesticTransferDiscardedCounter = new Counter({
  name: 'ppa_domestic_transfer_discarded_total',
  help: 'Count of TRANSFER trigger events discarded as domestic (Phase 1 out of scope, FSD §11)',
  registers: [registry],
});

export const recordDomesticTransferDiscarded = (): void => {
  domesticTransferDiscardedCounter.inc();
};

/**
 * Cross-cutting pain mapping pass: the FSD-owner-confirmed answer to "what
 * happens to a QUOTE with no FX leg" (`EqvtAmt` is schema-required on
 * pain.001/pain.013, but FSD §6.4.6 expects it absent for a domestic-
 * currency quote) - discard before mapping, the same shape as
 * `domesticTransferDiscardedCounter` above, not a degraded send.
 */
export const domesticQuoteDiscardedCounter = new Counter({
  name: 'ppa_domestic_quote_discarded_total',
  help: 'Count of QUOTE trigger events discarded as domestic - no FX leg, so EqvtAmt is not schema-buildable (FSD §6.4.6, FSD-owner-confirmed)',
  registers: [registry],
});

export const recordDomesticQuoteDiscarded = (): void => {
  domesticQuoteDiscardedCounter.inc();
};

/**
 * US-PPA-12 AC: a local schema-validation or field-completeness failure
 * "raises an alert" - this counter is that signal (same shape as
 * `domesticTransferDiscardedCounter` above), labeled by message type so a
 * spike in one message type's mapping is distinguishable from a broad
 * schema-pin drift affecting all four.
 */
export const localValidationFailedCounter = new Counter({
  name: 'ppa_local_validation_failed_total',
  help: 'Count of assembled messages that failed local schema validation or the pacs.008 field-completeness check (US-PPA-12) - dead-lettered, never sent to TMS',
  labelNames: ['messageType'],
  registers: [registry],
});

export const recordLocalValidationFailed = (messageType: string): void => {
  localValidationFailedCounter.inc({ messageType });
};

/**
 * US-PPA-13 AC: "the breaker's state (open/closed/half-open) is exposed as
 * a metric" (US-MON-01). A Gauge, not a Counter - state, not a count - with
 * the three states encoded numerically per Prometheus convention (a label
 * per state would also work, but a single gauge is simpler to alert on with
 * a plain threshold). 0 = closed, 1 = half-open, 2 = open.
 */
export const tmsCircuitBreakerStateGauge = new Gauge({
  name: 'ppa_tms_circuit_breaker_state',
  help: 'PPA->TMS circuit breaker state: 0=closed, 1=half-open, 2=open (US-PPA-13)',
  registers: [registry],
});

/**
 * US-PPA-15 AC: "every DLQ write immediately raises an operations alert."
 * One generic counter, incremented from `markWriteAheadFailed` itself - the
 * single choke point every dead-letter path (ANCHOR_UNRESOLVED, local
 * validation, TMS delivery, sweep exhaustion) already funnels through -
 * rather than one bespoke counter per call site. Labeled by error `code` so
 * a spike in one failure reason is distinguishable from a broad outage.
 */
export const dlqWriteCounter = new Counter({
  name: 'ppa_dlq_write_total',
  help: 'Count of entries written to the DLQ (write_ahead, status=failed), labeled by error code (US-PPA-15)',
  labelNames: ['code'],
  registers: [registry],
});

export const recordDlqWrite = (code: string): void => {
  dlqWriteCounter.inc({ code });
};

/**
 * US-PPA-16 AC: "does not raise the same alert as a true dead-letter
 * (failure). It raises a distinct informational alert" - a separate counter
 * from `dlqWriteCounter` above, incremented from `parked-correlation.service.ts`
 * whenever an in-progress leg is proactively parked ahead of its ValKey TTL.
 */
export const correlationParkedCounter = new Counter({
  name: 'ppa_correlation_parked_total',
  help: 'Count of in-progress correlation legs proactively parked to durable storage before their ValKey TTL expired (US-PPA-16) - informational, not a failure alert',
  registers: [registry],
});

export const recordCorrelationParked = (): void => {
  correlationParkedCounter.inc();
};

export const pacs008RawPartyIdCounter = new Counter({
  name: 'ppa_pacs008_raw_party_id_total',
  help: 'Count of pacs.008 party identifiers taken from the raw ILP packet because the cached quote had none - these accounts do not match the tokenized pain.001/pain.013 accounts',
  labelNames: ['role'] as const,
  registers: [registry],
});

export const recordPacs008RawPartyId = (role: 'payer' | 'payee'): void => {
  pacs008RawPartyIdCounter.inc({ role });
};
