import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { EventEnvelope } from './interfaces/event-envelope.js';
import { healthSchema, ingressSchema } from './schemas/routes.js';
import { checkLiveness, checkReadiness } from './services/health.service.js';

/**
 * Ingress routes (US-PPA-01).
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

const handleReadiness = (_req: FastifyRequest, reply: FastifyReply): void => {
  const result = checkReadiness();
  reply.code(result.ready ? HTTP_OK : HTTP_SERVICE_UNAVAILABLE).send(result);
};

// TODO(US-PPA-02): write-ahead persist before acknowledging. Stubbed as an
// immediate 200 for now so the endpoint contract (routes, mTLS, schema) can
// land ahead of that story.
const acknowledge = (_req: FastifyRequest<{ Body: EventEnvelope }>, reply: FastifyReply): void => {
  reply.code(HTTP_OK).send();
};

function Routes(fastify: FastifyInstance): void {
  fastify.get('/health/live', { schema: healthSchema('Liveness probe') }, handleLiveness);
  fastify.get('/health/ready', { schema: healthSchema('Readiness probe') }, handleReadiness);

  fastify.post<{ Body: EventEnvelope }>('/QUOTES', { schema: ingressSchema('QUOTE') }, acknowledge);
  fastify.post<{ Body: EventEnvelope }>('/FXQUOTES', { schema: ingressSchema('FXQUOTE') }, acknowledge);
  fastify.post<{ Body: EventEnvelope }>('/TRANSFERS', { schema: ingressSchema('TRANSFER') }, acknowledge);
  fastify.post<{ Body: EventEnvelope }>('/FXTRANSFERS', { schema: ingressSchema('FXTRANSFER') }, acknowledge);
}

export default Routes;
