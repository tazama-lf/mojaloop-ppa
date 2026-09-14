import { readFileSync } from 'node:fs';
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { configuration } from '../config.js';
import { loggerService } from '../logger.js';
import type { ReplayOutcome } from '../interfaces/write-ahead.js';
import { replaySchema } from '../schemas/operator-routes.js';
import { processEnvelope } from '../services/pipeline.service.js';
import { replayWriteAhead } from '../services/write-ahead.service.js';

/**
 * Operator-replay listener (US-PPA-15) - a separate mTLS-gated Fastify
 * instance from the MLA-only ingress one (`clients/fastify.ts`), mirroring
 * the precedent already set for `metrics-server.ts` (a different caller
 * gets its own listener, not a route mixed onto an existing one). See
 * `interfaces/config.ts`'s `OperatorConfig` doc comment for why this can't
 * just reuse MLA's allow-list or TMS's outbound identity.
 */

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_SERVICE_UNAVAILABLE = 503;

interface ReplayParams {
  id: string;
  msgType: string;
}

const OUTCOME_STATUS: Readonly<Record<ReplayOutcome, number>> = {
  resumed: HTTP_OK,
  // The replay *request* itself succeeded (it ran, was handled, and left the
  // entry correctly re-marked `failed`) even though the replayed send
  // didn't - the outcome in the body is what tells the operator that, not
  // an HTTP error status.
  failed: HTTP_OK,
  notFound: HTTP_NOT_FOUND,
  notFailed: HTTP_CONFLICT,
  // The replay didn't fail - it was deferred because the PPA->TMS circuit breaker is currently
  // open (write-ahead.service.ts's `replayWriteAhead`). 503 mirrors the same status the ingress
  // gate already returns to MLA for this exact condition (US-PPA-13's step-1 breaker check).
  deferred: HTTP_SERVICE_UNAVAILABLE,
};

const handleReplay = async (req: FastifyRequest<{ Params: ReplayParams }>, reply: FastifyReply): Promise<void> => {
  const outcome = await replayWriteAhead(req.params.id, req.params.msgType, processEnvelope);
  reply.code(OUTCOME_STATUS[outcome]).send({ outcome });
};

/** Builds and readies the operator app without binding a port, so tests can `inject()` against it directly. */
export async function buildOperatorApp(options: Record<string, unknown> = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, ...options }) as FastifyInstance;
  // Path includes msgType (not just id) - write_ahead is keyed by {id, msgType} (found and fixed
  // this session, schemas/write-ahead.ts), so id alone no longer identifies a unique row.
  app.post<{ Params: ReplayParams }>('/dlq/:id/:msgType/replay', { schema: replaySchema }, handleReplay);
  await app.ready();
  return app;
}

let server: FastifyInstance;

// Real listen/close - covered by a real smoke test (docker-compose), not
// unit tests, same as `clients/fastify.ts`'s equivalents.
/* istanbul ignore next */
export async function initializeOperatorServer(): Promise<FastifyInstance> {
  server = await buildOperatorApp({
    https: {
      cert: readFileSync(configuration.operator.mtls.certPath),
      key: readFileSync(configuration.operator.mtls.keyPath),
      ca: readFileSync(configuration.operator.mtls.caPath),
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    },
  });
  await server.listen({ port: configuration.operator.port, host: configuration.operator.host });
  loggerService.log(
    `Operator server listening on ${configuration.operator.host}:${configuration.operator.port}`,
    'initializeOperatorServer',
  );
  return server;
}

/* istanbul ignore next */
export async function destroyOperatorServer(): Promise<void> {
  await server.close();
}
