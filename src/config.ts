/**
 * Typed configuration, resolved once from the environment at require-time.
 *
 * A missing required variable fails the process at boot rather than at first
 * use.
 */

import type { Configuration } from './interfaces/config.js';

const DEFAULT_PORT = 3002;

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
  docsInsecureHttp: readBoolean('DOCS_INSECURE_HTTP', false),
};

if (configuration.docsInsecureHttp && configuration.nodeEnv !== 'dev') {
  throw new Error('DOCS_INSECURE_HTTP is only permitted when NODE_ENV=dev - it serves plain HTTP with no mTLS on every route');
}
