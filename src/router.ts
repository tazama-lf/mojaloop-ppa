import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { isCacheReachable } from './clients/cache.js';
import type { EventEnvelope } from './interfaces/event-envelope.js';
import {
  fxQuoteCallbackExample,
  fxQuoteRequestExample,
  fxTransferCallbackExample,
  fxTransferRequestExample,
  quoteCallbackExample,
  quoteRequestExample,
  transferFulfilExample,
  transferPrepareExample,
} from './schemas/ingress-examples.js';
import { ingressSchema, livenessSchema, readinessSchema } from './schemas/routes.js';
import { isTmsCircuitOpen } from './services/circuit-breaker.service.js';
import { checkLiveness, checkReadiness } from './services/health.service.js';
import { loggerService } from './logger.js';
import { processEnvelope } from './services/pipeline.service.js';
import { isWriteAheadStoreReachable, writeAhead } from './services/write-ahead.service.js';

/**
 * Ingress routes (US-PPA-01, US-PPA-02).
 *
 * Per-action rather than one generic endpoint, mirroring the per-action Kafka
 * topic model upstream. Each endpoint receives both legs of its event type
 * (request and callback), distinguished by the envelope's `msgType`.
 */

const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;

const handleLiveness = (_req: FastifyRequest, reply: FastifyReply): void => {
  reply.code(checkLiveness() ? HTTP_OK : HTTP_SERVICE_UNAVAILABLE).send();
};

const handleReadiness = async (_req: FastifyRequest, reply: FastifyReply): Promise<void> => {
  const result = await checkReadiness();
  reply.code(result.ready ? HTTP_OK : HTTP_SERVICE_UNAVAILABLE).send(result);
};

// US-PPA-13: step 1 also gates on the PPA→TMS circuit breaker - while
// tripped, PPA back-pressures MLA the same way as a ValKey/write-ahead-store
// outage (US-PPA-02 AC), rather than acking events it already knows it can't
// deliver and burning a full retry cycle on each one before dead-lettering.
const acknowledge = async (req: FastifyRequest<{ Body: EventEnvelope }>, reply: FastifyReply): Promise<void> => {
  const [writeAheadReachable, cacheReachable] = await Promise.all([isWriteAheadStoreReachable(), isCacheReachable()]);
  if (!writeAheadReachable || !cacheReachable || isTmsCircuitOpen()) {
    reply.code(HTTP_SERVICE_UNAVAILABLE).send();
    return;
  }

  try {
    await writeAhead(req.body);
    reply.code(HTTP_OK).send();
  } catch {
    // Reachable at the check but the write itself failed - do not ack an
    // event that is not durably recorded (US-PPA-02 AC).
    reply.code(HTTP_SERVICE_UNAVAILABLE).send();
    return;
  }

  // Fire-and-forget, deliberately: MLA already has its 200, and this is the
  // FSD's own intended shape (§6.3 step 2, "all processing from this point
  // is async") - not something the ack should wait on. A failure here isn't
  // lost: the entry stays `pending` and the startup sweep's bounded
  // retry-then-dead-letter logic (US-PPA-02 addendum) picks it up on the
  // next restart, using this same `processEnvelope` function.
  processEnvelope(req.body).catch((err: unknown) => {
    loggerService.error(`Post-ack processing failed for ${req.body.eventType}/${req.body.msgType} id=${req.body.id}`, err, 'acknowledge');
  });
};

function Routes(fastify: FastifyInstance): void {
  fastify.get('/health/live', { schema: livenessSchema }, handleLiveness);
  fastify.get('/health/ready', { schema: readinessSchema }, handleReadiness);

  fastify.post<{ Body: EventEnvelope }>(
    '/QUOTES',
    { schema: ingressSchema('QUOTE', [quoteRequestExample, quoteCallbackExample]) },
    acknowledge,
  );
  fastify.post<{ Body: EventEnvelope }>(
    '/FXQUOTES',
    { schema: ingressSchema('FXQUOTE', [fxQuoteRequestExample, fxQuoteCallbackExample]) },
    acknowledge,
  );
  fastify.post<{ Body: EventEnvelope }>(
    '/TRANSFERS',
    { schema: ingressSchema('TRANSFER', [transferPrepareExample, transferFulfilExample]) },
    acknowledge,
  );
  fastify.post<{ Body: EventEnvelope }>(
    '/FXTRANSFERS',
    { schema: ingressSchema('FXTRANSFER', [fxTransferRequestExample, fxTransferCallbackExample]) },
    acknowledge,
  );
}

export default Routes;
