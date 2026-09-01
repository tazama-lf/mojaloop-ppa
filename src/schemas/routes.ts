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

export const healthSchema = (summary: string): Record<string, unknown> => ({
  tags: ['health'],
  summary,
  response: {
    [HTTP_OK]: { description: 'Healthy', type: 'null' },
    [HTTP_SERVICE_UNAVAILABLE]: { description: 'Unhealthy', ...readinessResponseSchema },
  },
});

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
