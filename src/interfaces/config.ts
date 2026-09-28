/**
 * PPA's own write-ahead/DLQ store (FSD §4.7) - one Postgres instance, two
 * write paths (write-ahead on receipt, DLQ on failure), kept entirely
 * separate from Tazama's own Postgres/Redis/NATS.
 */
export interface PostgresConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string;
  ssl: boolean;
  poolMax: number;
  /** Bounded retry budget for the startup sweep's auto-resume of crash-orphaned `pending` entries (US-PPA-02 addendum) before they fall to the DLQ. */
  sweepMaxAttempts: number;
}

/**
 * ValKey (Redis-compatible) cache (FSD §4.5). Only the step-1 reachability
 * probe is in scope here (US-PPA-02) - correlation-state merging is a later
 * epic, not this story.
 */
export interface CacheConfig {
  host: string;
  port: number;
  password?: string;
  db: number;
  /**
   * Correlation-state TTL (US-PPA-06, FSD §9.3). Static default for now, not
   * the FSD's real formula - `max(expected transaction timeout, worst-case
   * MLA->PPA transit + Kafka lag) + buffer`. 300s covers any realistic
   * COMESA cross-border transaction window plus Kafka lag with headroom;
   * retune once real DRPP transit/lag numbers exist.
   */
  correlationTtlSeconds: number;
  /**
   * US-PPA-16: how close to expiry (remaining ValKey TTL, in seconds) an
   * in-progress leg must be before `correlation-park.service.ts` parks it.
   * ValKey has no "about to expire" push notification, only "expired" after
   * the fact - this threshold is what turns the periodic `SCAN` sweep
   * (`parkScanIntervalMs` below) into an effective early-warning window.
   */
  parkThresholdSeconds: number;
  /** Scan cadence for the TTL-expiry monitor (US-PPA-16) - a simple in-process interval timer, same operational-choice reasoning as US-PPA-15's DLQ purge scheduler. */
  parkScanIntervalMs: number;
}

/**
 * Prometheus scrape endpoint (CCH's confirmed monitoring stack - System
 * Deployment IDD §10: Prometheus/Grafana/Loki/Tempo/Mimir). A separate
 * listener from the ingress Fastify instance, not a route on it: Prometheus
 * scrapes over the cluster-internal network, never through Nginx, so this
 * listener is plain HTTP, secured by network segmentation rather than a
 * cert check - the same reasoning the ingress and operator listeners now
 * also follow (see `clients/fastify.ts`'s and `clients/operator.ts`'s doc
 * comments).
 */
export interface MetricsConfig {
  host: string;
  port: number;
}

/**
 * PPA's *outbound* mTLS identity when calling TMS (US-PPA-13, FSD §6.6) -
 * the *client* identity PPA presents to TMS. This is the only mTLS PPA
 * itself still runs - both inbound listeners (ingress and operator-replay)
 * are now plain HTTP, secured by network segmentation instead (see
 * `clients/fastify.ts`'s and `clients/operator.ts`'s doc comments).
 */
export interface TmsMtlsConfig {
  /** PPA's own client certificate (PEM), presented to TMS. */
  certPath: string;
  /** PPA's client private key (PEM). */
  keyPath: string;
  /** CA TMS's server certificate must chain to. */
  caPath: string;
}

/**
 * PPA -> TMS dispatch (US-PPA-13, FSD §6.6/§6.7/§9.5). Retry/breaker
 * numbers are explicitly unconfirmed (FSD Open Item #1, R-31) - defaulted
 * to the only concretely-stated numeric precedent elsewhere in the same FSD
 * (the analogous MLA->PPA retry: 3 attempts, 1s/2s/4s backoff+jitter),
 * fully overridable via env, and flagged as a placeholder pending real
 * confirmation - not treated as final.
 *
 * `auth` is the real Auth-lib -> Auth-service -> Keycloak chain (FSD §6.6):
 * PPA logs in against auth-service's `POST /v1/auth/login` with a service
 * account username/password, and auth-service itself does the actual
 * credential exchange with Keycloak - PPA never talks to Keycloak directly.
 * See `auth.service.ts`'s doc comment for the token caching/refresh
 * behaviour built on top of this.
 */
export interface TmsConfig {
  baseUrl: string;
  mtls: TmsMtlsConfig;
  /** Per-attempt request timeout - not FSD-stated, a sane operational default (flagged, same as retry/breaker numbers). */
  timeoutMs: number;
  retry: {
    maxAttempts: number;
    /** Base delay for exponential backoff (attempt 1 -> baseDelayMs, attempt 2 -> 2x, attempt 3 -> 4x), before jitter. */
    baseDelayMs: number;
  };
  circuitBreaker: {
    /** Consecutive 5xx/timeout failures (across messages, not per-message) before the breaker trips (AC). */
    failureThreshold: number;
    /** How long the breaker stays open before allowing a single half-open probe attempt through. */
    resetIntervalMs: number;
  };
  auth: {
    /** auth-service's login endpoint, e.g. `http://auth-service:3020/v1/auth/login`. */
    loginUrl: string;
    username: string;
    password: string;
    /** Only used if the issued token's own `exp` claim can't be decoded - a defensive fallback, not the normal path. */
    fallbackTtlMs: number;
  };
}

/**
 * The operator-replay listener (US-PPA-15) - a separate Fastify instance
 * from the MLA-facing ingress one (`clients/fastify.ts`), mirroring the
 * precedent already set for `metrics-server.ts` (a different caller gets
 * its own listener, not a route mixed onto an existing one). Plain HTTP,
 * same as both those listeners - see `clients/operator.ts`'s doc comment
 * for why its own mTLS was removed.
 */
export interface OperatorConfig {
  host: string;
  port: number;
}

/** DLQ retention/purge (US-PPA-15 AC: "90-day retention... purged or archived"). No external job scheduler exists in this codebase - a simple in-process interval timer, not an assumed cron; flagged as an operational choice, not just a code one. */
export interface DlqConfig {
  retentionDays: number;
  purgeIntervalMs: number;
}

export interface Configuration {
  functionName: string;
  nodeEnv: string;
  host: string;
  port: number;
  logLevel: string;
  logPretty: boolean;
  postgres: PostgresConfig;
  cache: CacheConfig;
  metrics: MetricsConfig;
  tms: TmsConfig;
  operator: OperatorConfig;
  dlq: DlqConfig;
}
