import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import { Ajv } from 'ajv';
// ajv-formats' CJS default export isn't picked up cleanly under NodeNext ESM resolution - cast, not a behavior change.
import addFormatsPlugin from 'ajv-formats';
const addFormats = addFormatsPlugin as unknown as (ajv: Ajv) => Ajv;
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import Routes from '../router.js';
import envelopeSchema from '../schemas/event-envelope.json' with { type: 'json' };
import { writeAheadValidationFailure } from '../services/write-ahead.service.js';

/**
 * Fastify instance for the PPA's ingress.
 *
 * Plain HTTP - mTLS is terminated at Nginx, not here. MLA reaches PPA only
 * via Nginx, in the same environment, and PPA's own port is restricted to
 * that path at the network layer (not something this code enforces).
 * Originally the ingress ran its own mTLS handshake (US-PPA-01), which
 * turned out to be an architectural oversight once Nginx sat in front of
 * PPA on the same path MLA's health checks also use: Nginx can't easily
 * present a client cert on their behalf, and duplicating the cert check
 * behind Nginx added no real security, since anything that can't reach
 * Nginx can't reach PPA either. Removed in favour of one place (Nginx) that
 * enforces mTLS, one CA to rotate, and no more health-check-vs-mTLS
 * conflict. PPA's *outbound* mTLS to TMS (`clients/tms.ts`) and the
 * separate operator-replay listener (`clients/operator.ts`) are unrelated
 * trust domains, not in scope for this change.
 *
 * ajv is configured with neither `removeAdditional` nor `useDefaults`:
 * silently stripping a field the MLA sent would hide contract drift this
 * validation exists to catch - the envelope schema sets
 * `additionalProperties: false` so an unrecognised field is a visible 400.
 */

export const eventEnvelopeSchema = { ...envelopeSchema, $id: 'eventEnvelopeSchema' };

const ajv = new Ajv({
  removeAdditional: false,
  useDefaults: false,
  coerceTypes: false,
  strict: false,
  allErrors: true,
});

addFormats(ajv);
ajv.addSchema(eventEnvelopeSchema);

let fastify: FastifyInstance;

/** Builds and readies a Fastify instance with schemas, swagger and routes registered. */
export async function buildApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false }) as FastifyInstance;

  app.addSchema(eventEnvelopeSchema);
  app.setValidatorCompiler(({ schema }) => ajv.compile(schema));

  // US-PPA-03: validation is ajv alone (setValidatorCompiler above) - this
  // handler does no checking of its own, it only persists ajv's verdict. A
  // rejected envelope lands in the DLQ (same write_ahead table, status
  // 'failed', per FSD §4.7) with the specific failed check, instead of just
  // vanishing with a 400 - the 400 itself is otherwise unchanged
  // (reply.send(error) preserves Fastify's default status/shape).
  app.setErrorHandler(async (error: FastifyError, request, reply) => {
    if (error.validation && error.validationContext === 'body') {
      const failedCheck = error.validation.map((issue) => `${issue.instancePath || '/'} ${issue.message ?? ''}`.trim()).join('; ');
      await writeAheadValidationFailure(request.body, failedCheck);
    }
    await reply.send(error);
  });

  await app.register(fastifySwagger, {
    openapi: {
      info: {
        title: 'PPA Ingress API',
        description: 'Per-action inbound endpoints exposed by the Payment Platform Adaptor (US-PPA-01).',
        version: '1.0.0',
      },
      tags: [
        { name: 'ingress', description: 'MLA event ingestion endpoints' },
        { name: 'health', description: 'Liveness/readiness probes' },
      ],
    },
  });
  await app.register(fastifySwaggerUi, { routePrefix: '/documentation' });

  app.register(Routes);
  await app.ready();
  return app;
}

/* istanbul ignore next */
export default async function initializeFastifyClient(): Promise<FastifyInstance> {
  fastify = await buildApp();
  return fastify;
}

/* istanbul ignore next */
export async function destroyFastifyClient(): Promise<void> {
  await fastify.close();
}
