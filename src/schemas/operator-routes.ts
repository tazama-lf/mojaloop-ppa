/**
 * Route schema for the operator-replay listener (US-PPA-15/17,
 * `clients/operator.ts`). Not exposed through a Swagger UI - operators, not
 * external integrators, are the audience, and this listener isn't reachable
 * from outside trusted operator tooling in the first place (network
 * segmentation, not mTLS - see `clients/operator.ts`'s doc comment), so a
 * browsable `/documentation` page isn't the right fit here the way it is
 * for the MLA-facing ingress API. This schema still buys real Fastify
 * request validation on `params`, and is the in-code reference for what
 * the route actually accepts - mirrors `schemas/routes.ts`'s
 * `ingressSchema` shape.
 */

const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const HTTP_CONFLICT = 409;
const HTTP_SERVICE_UNAVAILABLE = 503;

export const replaySchema: Record<string, unknown> = {
  summary: 'Replay one DLQ (dead-lettered write-ahead) entry',
  description:
    'Re-injects a `failed` write_ahead entry through the same processEnvelope the startup sweep and live ingress already ' +
    'share. `id`/`msgType` together identify the row (write_ahead is keyed by both, not `id` alone - a request and its ' +
    'callback can share the same `id`). Every replay writes its own `replay-of` audit_log entry regardless of outcome.',
  params: {
    type: 'object',
    required: ['id', 'msgType'],
    properties: {
      id: { type: 'string', description: 'The envelope id of the DLQ entry (write_ahead.id).' },
      msgType: {
        type: 'string',
        enum: ['request', 'callback'],
        description: 'The envelope msgType - together with id, identifies the row.',
      },
    },
  },
  response: {
    [HTTP_OK]: {
      description: 'The replay ran. `outcome` in the body is `resumed` (now completed) or `failed` (still failed, with a fresh reason).',
      type: 'object',
      properties: { outcome: { type: 'string', enum: ['resumed', 'failed'] } },
    },
    [HTTP_NOT_FOUND]: {
      description: 'No write_ahead row exists for this {id, msgType}.',
      type: 'object',
      properties: { outcome: { type: 'string', enum: ['notFound'] } },
    },
    [HTTP_CONFLICT]: {
      description: 'The row exists but is not a DLQ entry (it is pending or already completed) - nothing to replay.',
      type: 'object',
      properties: { outcome: { type: 'string', enum: ['notFailed'] } },
    },
    [HTTP_SERVICE_UNAVAILABLE]: {
      description:
        'The replay was deferred - the PPA->TMS circuit breaker is currently open. The entry was left exactly as it was (not re-dead-lettered) - retry shortly.',
      type: 'object',
      properties: { outcome: { type: 'string', enum: ['deferred'] } },
    },
  },
};
