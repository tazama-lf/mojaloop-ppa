/**
 * Typed configuration, resolved once from the environment at require-time.
 *
 * A missing required variable fails the process at boot rather than at first
 * use.
 */

import type { Configuration } from './interfaces/config.js';

const DEFAULT_PORT = 3002;
const DEFAULT_PG_PORT = 5432;
const DEFAULT_PG_POOL_MAX = 10;
const DEFAULT_SWEEP_MAX_ATTEMPTS = 3;
const DEFAULT_CACHE_PORT = 6379;
const DEFAULT_CACHE_DB = 0;
const DEFAULT_CORRELATION_TTL_SECONDS = 300;
const DEFAULT_PARK_THRESHOLD_SECONDS = 30; // US-PPA-16: park when <=30s of TTL remain
const DEFAULT_PARK_SCAN_INTERVAL_MS = 10000; // 10s - fine enough granularity relative to the 30s default threshold
const DEFAULT_METRICS_PORT = 9464; // OpenTelemetry/Prometheus convention for a Node.js exporter's default port
// US-PPA-13: FSD Open Item #1/R-31 leaves these unconfirmed - defaults borrowed from the FSD's own
// stated MLA->PPA precedent (3 attempts, 1s/2s/4s backoff+jitter), not a real confirmed PPA->TMS number.
const DEFAULT_TMS_TIMEOUT_MS = 5000;
const DEFAULT_TMS_RETRY_MAX_ATTEMPTS = 3;
const DEFAULT_TMS_RETRY_BASE_DELAY_MS = 1000;
const DEFAULT_TMS_BREAKER_FAILURE_THRESHOLD = 5;
const DEFAULT_TMS_BREAKER_RESET_INTERVAL_MS = 30000;
const DEFAULT_TMS_AUTH_FALLBACK_TTL_MS = 300000; // 5 minutes - defensive only, see TmsConfig's doc comment
const DEFAULT_OPERATOR_PORT = 3010;
const DEFAULT_DLQ_RETENTION_DAYS = 90; // US-PPA-15 AC
const DEFAULT_DLQ_PURGE_INTERVAL_MS = 86400000; // 24h - purge check cadence, not the retention window itself

const readString = (name: string, fallback?: string): string => {
  const value = process.env[name];
  if (value === undefined || value === '') {
    if (fallback === undefined) {
      throw new Error(`Required environment variable ${name} is not set`);
    }
    return fallback;
  }
  return value;
};

const readNumber = (name: string, fallback: number): number => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;

  const value = Number(raw);
  if (Number.isNaN(value)) {
    throw new Error(`Environment variable ${name} must be a number, got "${raw}"`);
  }
  return value;
};

const readBoolean = (name: string, fallback: boolean): boolean => {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return raw.toLowerCase() === 'true';
};

/** An unset variable and an explicitly empty one both mean "not configured" here. */
const readOptional = (name: string): string | undefined => {
  const value = process.env[name];
  return value === undefined || value === '' ? undefined : value;
};

const cachePassword = readOptional('CACHE_PASSWORD');

export const configuration: Configuration = {
  functionName: readString('FUNCTION_NAME', 'payment-platform-adaptor'),
  nodeEnv: readString('NODE_ENV', 'dev'),
  host: readString('HOST', '0.0.0.0'),
  port: readNumber('PORT', DEFAULT_PORT),
  logLevel: readString('LOG_LEVEL', 'info'),
  logPretty: readBoolean('LOG_PRETTY', false),
  mtls: {
    certPath: readString('MTLS_CERT_PATH', 'certs/ppa-server.crt'),
    keyPath: readString('MTLS_KEY_PATH', 'certs/ppa-server.key'),
    caPath: readString('MTLS_CA_PATH', 'certs/mla-client-ca.crt'),
  },
  postgres: {
    host: readString('PG_HOST', 'localhost'),
    port: readNumber('PG_PORT', DEFAULT_PG_PORT),
    user: readString('PG_USER', 'ppa'),
    password: readString('PG_PASSWORD', 'ppa'),
    database: readString('PG_DATABASE', 'ppa'),
    ssl: readBoolean('PG_SSL', false),
    poolMax: readNumber('PG_POOL_MAX', DEFAULT_PG_POOL_MAX),
    sweepMaxAttempts: readNumber('WRITE_AHEAD_MAX_ATTEMPTS', DEFAULT_SWEEP_MAX_ATTEMPTS),
  },
  cache: {
    host: readString('CACHE_HOST', 'localhost'),
    port: readNumber('CACHE_PORT', DEFAULT_CACHE_PORT),
    ...(cachePassword === undefined ? {} : { password: cachePassword }),
    db: readNumber('CACHE_DB', DEFAULT_CACHE_DB),
    correlationTtlSeconds: readNumber('CACHE_CORRELATION_TTL_SECONDS', DEFAULT_CORRELATION_TTL_SECONDS),
    parkThresholdSeconds: readNumber('CACHE_PARK_THRESHOLD_SECONDS', DEFAULT_PARK_THRESHOLD_SECONDS),
    parkScanIntervalMs: readNumber('CACHE_PARK_SCAN_INTERVAL_MS', DEFAULT_PARK_SCAN_INTERVAL_MS),
  },
  metrics: {
    host: readString('METRICS_HOST', '0.0.0.0'),
    port: readNumber('METRICS_PORT', DEFAULT_METRICS_PORT),
  },
  tms: {
    baseUrl: readString('TMS_BASE_URL', 'https://localhost:9443'),
    mtls: {
      certPath: readString('TMS_MTLS_CERT_PATH', 'certs/ppa-client.crt'),
      keyPath: readString('TMS_MTLS_KEY_PATH', 'certs/ppa-client.key'),
      caPath: readString('TMS_MTLS_CA_PATH', 'certs/tms-server-ca.crt'),
    },
    timeoutMs: readNumber('TMS_TIMEOUT_MS', DEFAULT_TMS_TIMEOUT_MS),
    retry: {
      maxAttempts: readNumber('TMS_RETRY_MAX_ATTEMPTS', DEFAULT_TMS_RETRY_MAX_ATTEMPTS),
      baseDelayMs: readNumber('TMS_RETRY_BASE_DELAY_MS', DEFAULT_TMS_RETRY_BASE_DELAY_MS),
    },
    circuitBreaker: {
      failureThreshold: readNumber('TMS_BREAKER_FAILURE_THRESHOLD', DEFAULT_TMS_BREAKER_FAILURE_THRESHOLD),
      resetIntervalMs: readNumber('TMS_BREAKER_RESET_INTERVAL_MS', DEFAULT_TMS_BREAKER_RESET_INTERVAL_MS),
    },
    auth: {
      loginUrl: readString('TMS_AUTH_LOGIN_URL', 'http://localhost:3020/v1/auth/login'),
      username: readString('TMS_AUTH_USERNAME', ''),
      password: readString('TMS_AUTH_PASSWORD', ''),
      fallbackTtlMs: readNumber('TMS_AUTH_FALLBACK_TTL_MS', DEFAULT_TMS_AUTH_FALLBACK_TTL_MS),
    },
  },
  operator: {
    host: readString('OPERATOR_HOST', '0.0.0.0'),
    port: readNumber('OPERATOR_PORT', DEFAULT_OPERATOR_PORT),
    mtls: {
      certPath: readString('OPERATOR_MTLS_CERT_PATH', 'certs/ppa-operator-server.crt'),
      keyPath: readString('OPERATOR_MTLS_KEY_PATH', 'certs/ppa-operator-server.key'),
      caPath: readString('OPERATOR_MTLS_CA_PATH', 'certs/operator-client-ca.crt'),
    },
  },
  dlq: {
    retentionDays: readNumber('DLQ_RETENTION_DAYS', DEFAULT_DLQ_RETENTION_DAYS),
    purgeIntervalMs: readNumber('DLQ_PURGE_INTERVAL_MS', DEFAULT_DLQ_PURGE_INTERVAL_MS),
  },
  docsInsecureHttp: readBoolean('DOCS_INSECURE_HTTP', false),
};

if (configuration.docsInsecureHttp && configuration.nodeEnv !== 'dev') {
  throw new Error('DOCS_INSECURE_HTTP is only permitted when NODE_ENV=dev - it serves plain HTTP with no mTLS on every route');
}
