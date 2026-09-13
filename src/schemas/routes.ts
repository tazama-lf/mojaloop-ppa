/** OpenAPI/validation schemas for the ingress and health routes (US-PPA-01). */

import type { EventEnvelope } from '../interfaces/event-envelope.js';

const HTTP_OK = 200;
const HTTP_SERVICE_UNAVAILABLE = 503;

const readinessResponseSchema = {
  type: 'object',
  properties: {
    ready: { type: 'boolean' },
    checks: {
      type: 'object',
      properties: { writeAheadStore: { type: 'boolean' } },
    },
  },
};

export const livenessSchema: Record<string, unknown> = {
  tags: ['health'],
  summary: 'Liveness probe',
  response: {
    [HTTP_OK]: { description: 'Process is responsive', type: 'null' },
  },
};

export const readinessSchema: Record<string, unknown> = {
  tags: ['health'],
  summary: 'Readiness probe',
  response: {
    [HTTP_OK]: { description: 'Instance-local dependencies are reachable', ...readinessResponseSchema },
    [HTTP_SERVICE_UNAVAILABLE]: { description: 'An instance-local dependency is unreachable', ...readinessResponseSchema },
  },
};

/**
 * `examples` are real FSD §7 corridor-capture bodies (`ingress-examples.ts`),
 * not invented - the same fixtures `translation.service.test.ts` verifies
 * field-by-field. Wrapped in `allOf` rather than a bare `$ref` sibling:
 * `@fastify/swagger`'s OpenAPI generation collapses a bare `{ $ref, examples }`
 * object down to just the `$ref` (confirmed empirically against this
 * route's own generated doc - `examples` was silently dropped), because a
 * schema that's *only* a `$ref` gets replaced outright. `allOf` makes this
 * an actual object with its own keys, which survives.
 */
export const ingressSchema = (eventType: string, examples: EventEnvelope[]): Record<string, unknown> => ({
  tags: ['ingress'],
  summary: `Ingest a ${eventType} request or callback event`,
  description: 'Both legs of the event type (request and callback) are accepted here, distinguished by the envelope `msgType`.',
  body: { allOf: [{ $ref: 'eventEnvelopeSchema#' }], examples },
  response: {
    [HTTP_OK]: { description: 'Envelope accepted and durably persisted', type: 'null' },
    [HTTP_SERVICE_UNAVAILABLE]: { description: 'ValKey, write-ahead store, or the PPA→TMS circuit breaker is unavailable', type: 'null' },
  },
});
