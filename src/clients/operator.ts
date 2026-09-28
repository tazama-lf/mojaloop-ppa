import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import { configuration } from '../config.js';
import { loggerService } from '../logger.js';
import type { ReplayOutcome } from '../interfaces/write-ahead.js';
import { replaySchema } from '../schemas/operator-routes.js';
import { processEnvelope } from '../services/pipeline.service.js';
import { replayWriteAhead } from '../services/write-ahead.service.js';

/**
 * Operator-replay listener (US-PPA-15) - a separate Fastify instance from
 * the MLA-facing ingress one (`clients/fastify.ts`), mirroring the
 * precedent already set for `metrics-server.ts` (a different caller gets
 * its own listener, not a route mixed onto an existing one).
 *
 * Plain HTTP, same reasoning as the ingress listener's own mTLS removal
 * (see `clients/fastify.ts`'s doc comment): this listener isn't reachable
 * from MLA's traffic at all, only from operator tooling in the same
 * environment, so a second cert check behind that network boundary adds no
 * real security. Note the audit trail (`audit-log.service.ts`) never
 * actually recorded the caller's cert subject - it logs the replay outcome
 * against the DLQ entry, not who triggered it - so nothing there regresses.
 * This listener does perform a privileged, state-changing action (replaying
 * a DLQ entry), so restricting its port to trusted operator tooling only -
 * enforced at the network layer, not in this code - still matters, same as
 * it did before this change.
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
export async function buildOperatorApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false }) as FastifyInstance;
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
  server = await buildOperatorApp();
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
