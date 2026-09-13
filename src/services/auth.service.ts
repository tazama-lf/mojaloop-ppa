import { configuration } from '../config.js';
import { loggerService } from '../logger.js';

/**
 * US-PPA-13's real bearer-token chain (FSD §6.6): PPA is the "Auth-lib"
 * leg - it logs in against auth-service's `POST /v1/auth/login` with a
 * service-account username/password, and auth-service itself does the
 * actual credential exchange with Keycloak and returns a signed Tazama
 * token (RS256, verified by TMS against the matching public key - see
 * `deploy/README.md` for the local test-deployment setup this was
 * verified against). PPA never talks to Keycloak directly.
 *
 * Proactively refreshes before the token's own `exp` claim, per the FSD's
 * assumption ("refresh proactively before expiry, not reactively after the
 * first 401") - the token is decoded (not verified; verification is TMS's
 * job, not the caller's) purely to read `exp`. A single in-flight login is
 * shared across concurrent callers so a burst of sends around expiry
 * triggers one login, not one per call.
 */

interface CachedToken {
  token: string;
  /** ms since epoch. */
  expiresAt: number;
}

const MS_PER_SECOND = 1000;
const JWT_PART_COUNT = 3;
const PAYLOAD_INDEX = 1;
const REFRESH_SKEW_MS = 30000; // refresh 30s ahead of actual expiry, not reactively after a 401

let cached: CachedToken | undefined;
let inFlight: Promise<CachedToken> | undefined;

/** Reads a JWT's `exp` claim without verifying its signature - verification is TMS's job; PPA only needs to know when to refresh. */
function decodeExpiryMs(token: string): number | undefined {
  const parts = token.split('.');
  const payloadSegment = parts[PAYLOAD_INDEX];
  if (parts.length !== JWT_PART_COUNT || payloadSegment === undefined) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(payloadSegment, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' ? payload.exp * MS_PER_SECOND : undefined;
  } catch {
    return undefined;
  }
}

/** auth-service replies with the bare signed JWT - as raw text in some Fastify reply configurations, JSON-quoted in others. Handles both. */
function parseTokenBody(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return JSON.parse(trimmed) as string;
  }
  return trimmed;
}

async function login(fetchImpl: typeof fetch): Promise<CachedToken> {
  const response = await fetchImpl(configuration.tms.auth.loginUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: configuration.tms.auth.username, password: configuration.tms.auth.password }),
  });
  if (!response.ok) {
    throw new Error(`auth-service login failed: ${response.status}`);
  }
  const token = parseTokenBody(await response.text());
  const expiresAt = decodeExpiryMs(token) ?? Date.now() + configuration.tms.auth.fallbackTtlMs;
  return { token, expiresAt };
}

/** `fetchImpl` is injectable so this is unit-tested without a real network call - real callers use the default (global `fetch`). */
export async function getBearerToken(fetchImpl: typeof fetch = fetch): Promise<string> {
  if (cached !== undefined && Date.now() < cached.expiresAt - REFRESH_SKEW_MS) {
    return cached.token;
  }
  inFlight ??= login(fetchImpl)
    .catch((err: unknown) => {
      loggerService.error(`Failed to obtain a TMS bearer token from auth-service: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    })
    .finally(() => {
      inFlight = undefined;
    });
  const result = await inFlight;
  // eslint-disable-next-line require-atomic-updates -- safe: `inFlight` is the single writer gate, so every concurrent caller awaits the same promise and assigns the same value, never a stale one
  cached = result;
  return result.token;
}

/** Test-only reset - real callers never need to forget a cached token by hand. */
export function resetBearerTokenCache(): void {
  cached = undefined;
  inFlight = undefined;
}
