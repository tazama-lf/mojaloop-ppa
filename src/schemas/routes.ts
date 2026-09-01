/** OpenAPI/validation schemas for the ingress and health routes (US-PPA-01). */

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

export const ingressSchema = (eventType: string): Record<string, unknown> => ({
  tags: ['ingress'],
  summary: `Ingest a ${eventType} request or callback event`,
  description: "Both legs of the event type (request and callback) are accepted here, distinguished by the envelope's `msgType`.",
  body: { $ref: 'eventEnvelopeSchema#' },
  response: {
    [HTTP_OK]: { description: 'Envelope accepted and durably persisted', type: 'null' },
    [HTTP_SERVICE_UNAVAILABLE]: { description: 'ValKey, write-ahead store, or the PPA→TMS circuit breaker is unavailable', type: 'null' },
  },
});
