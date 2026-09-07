export interface MtlsConfig {
  /** PPA's own server certificate (PEM), presented to connecting clients. */
  certPath: string;
  /** PPA's server private key (PEM). */
  keyPath: string;
  /** CA (or single leaf cert) MLA's client certificate must chain to. Allow-list of exactly one entry, per US-PPA-01. */
  caPath: string;
}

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
}

/**
 * Prometheus scrape endpoint (CCH's confirmed monitoring stack - System
 * Deployment IDD §10: Prometheus/Grafana/Loki/Tempo/Mimir). Deliberately a
 * separate listener from the mTLS ingress Fastify instance, not a route on
 * it: Prometheus scrapes over the cluster-internal network, never through
 * the public load balancer MLA's traffic uses (IDD §11.1's subnet model),
 * and requiring a client cert here would mean either breaking US-PPA-01's
 * "exactly one allow-listed certificate" contract or mixing an external
 * caller's trust domain with an internal scraper's - so this listener is
 * plain HTTP, secured by network segmentation, not mTLS.
 */
export interface MetricsConfig {
  host: string;
  port: number;
}

export interface Configuration {
  functionName: string;
  nodeEnv: string;
  host: string;
  port: number;
  logLevel: string;
  logPretty: boolean;
  mtls: MtlsConfig;
  postgres: PostgresConfig;
  cache: CacheConfig;
  metrics: MetricsConfig;
  /**
   * Dev-only escape hatch: serves plain HTTP instead of mTLS, so tools like a
   * browser (Swagger UI) that can't easily present a client cert can reach
   * the server. This drops mTLS for every route, not just /documentation -
   * there is no per-route TLS. Refused at boot outside `nodeEnv !== 'dev'`.
   */
  docsInsecureHttp: boolean;
}
