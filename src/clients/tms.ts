import { readFileSync } from 'node:fs';
import { Agent } from 'undici';
import { configuration } from '../config.js';
import type { IsoMessageType } from '../interfaces/classification.js';
import { getBearerToken } from '../services/auth.service.js';
import { loggerService } from '../logger.js';

/**
 * PPA -> TMS HTTP dispatch (US-PPA-13, FSD §6.6). One POST attempt per call
 * - no retry/backoff/circuit-breaker logic here, that's
 * `dispatch.service.ts`'s job; this is purely "send once, classify the
 * result." Endpoint is version-pinned per message type (AC):
 * `POST /v1/evaluate/iso20022/{isoMessageType}` - `IsoMessageType`'s own
 * enum values already are those exact suffixes (`pain.001.001.11`, etc.),
 * so no separate lookup table is needed.
 */

export type TmsSendOutcome =
  | { kind: 'success' }
  | { kind: 'client-error'; status: number; description: string }
  | { kind: 'server-error'; status?: number; description: string };

let agent: Agent | undefined;

// istanbul ignore next -- real mTLS agent construction reads real cert files and opens real TLS connections; exercised via a real client in integration, not unit tests (same precedent as clients/fastify.ts's https server setup for the inbound side)
function getTmsAgent(): Agent {
  agent ??= new Agent({
    connect: {
      cert: readFileSync(configuration.tms.mtls.certPath),
      key: readFileSync(configuration.tms.mtls.keyPath),
      ca: readFileSync(configuration.tms.mtls.caPath),
    },
  });
  return agent;
}

const HTTP_CLIENT_ERROR_MIN = 400;
const HTTP_CLIENT_ERROR_MAX = 499;

/** Injectable seams, so `postToTms` is unit-testable without a real TLS handshake or a real auth-service call - real callers rely on the defaults. */
export interface PostToTmsDeps {
  fetchImpl?: typeof fetch;
  dispatcherFactory?: () => Agent;
  getBearerTokenFn?: typeof getBearerToken;
}

export async function postToTms(isoMessageType: IsoMessageType, message: unknown, deps: PostToTmsDeps = {}): Promise<TmsSendOutcome> {
  const { fetchImpl = fetch, dispatcherFactory = getTmsAgent, getBearerTokenFn = getBearerToken } = deps;
  const url = `${configuration.tms.baseUrl}/v1/evaluate/iso20022/${isoMessageType}`;

  try {
    // Token fetch is inside this try, not before it: a transient
    // auth-service outage should retry/circuit-break exactly like a TMS
    // outage (FSD §9.4's "token refresh failure must be separately
    // alerted... before the failure cascades"), not crash `dispatchToTms`'s
    // caller with an unclassified exception.
    const token = await getBearerTokenFn();

    // `unknown` first: Node's built-in fetch types (`undici-types`, via
    // @types/node) and the standalone `undici` package's own types describe
    // slightly different (but runtime-compatible) `Dispatcher` shapes - a
    // known friction point between the two, not a real type mismatch.
    const response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(message),
      dispatcher: dispatcherFactory(),
      signal: AbortSignal.timeout(configuration.tms.timeoutMs),
    } as unknown as RequestInit);

    if (response.ok) return { kind: 'success' };
    if (response.status >= HTTP_CLIENT_ERROR_MIN && response.status <= HTTP_CLIENT_ERROR_MAX) {
      return { kind: 'client-error', status: response.status, description: `TMS returned ${response.status}` };
    }
    return { kind: 'server-error', status: response.status, description: `TMS returned ${response.status}` };
  } catch (err) {
    const description = err instanceof Error ? err.message : String(err);
    loggerService.warn(`TMS POST for ${isoMessageType} failed: ${description}`, 'postToTms');
    return { kind: 'server-error', description };
  }
}
