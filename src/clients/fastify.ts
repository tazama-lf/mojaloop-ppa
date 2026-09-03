import { readFileSync } from 'node:fs';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import { Ajv } from 'ajv';
// ajv-formats' CJS default export isn't picked up cleanly under NodeNext ESM resolution - cast, not a behavior change.
import addFormatsPlugin from 'ajv-formats';
const addFormats = addFormatsPlugin as unknown as (ajv: Ajv) => Ajv;
import Fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { configuration } from '../config.js';
import { loggerService } from '../logger.js';
import Routes from '../router.js';
import envelopeSchema from '../schemas/event-envelope.json' with { type: 'json' };
import { writeAheadValidationFailure } from '../services/write-ahead.service.js';

/**
 * Fastify instance for the PPA's ingress, served over mutual TLS.
 *
 * `requestCert` + `rejectUnauthorized` reject any connection without a
 * recognised client certificate at the TLS layer - before Fastify routing or
 * application logic runs - per US-PPA-01. The allow-list (`ca`) is
 * configured to contain exactly the MLA's certificate (or its CA).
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

/**
 * Builds and readies a Fastify instance with schemas, swagger and routes
 * registered - everything except the transport (`https` options), so tests
 * can `inject()` against a plain HTTP instance without real certs.
 */
export async function buildApp(options: Record<string, unknown> = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: false, ...options }) as FastifyInstance;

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

// TODO(US-PPA-01 follow-up): cover with a real mTLS integration test (self-signed
// certs, live HTTPS handshake) - `inject()` in router.test.ts can't exercise the
// TLS layer these two functions set up. Excluded from coverage until then.
/* istanbul ignore next */
export default async function initializeFastifyClient(): Promise<FastifyInstance> {
  if (configuration.docsInsecureHttp) {
    loggerService.warn('DOCS_INSECURE_HTTP is set - serving plain HTTP with NO mTLS on any route. Dev only.', 'initializeFastifyClient');
    fastify = await buildApp();
    return fastify;
  }

  fastify = await buildApp({
    https: {
      cert: readFileSync(configuration.mtls.certPath),
      key: readFileSync(configuration.mtls.keyPath),
      ca: readFileSync(configuration.mtls.caPath),
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    },
  });
  return fastify;
}

/* istanbul ignore next */
export async function destroyFastifyClient(): Promise<void> {
  await fastify.close();
}
