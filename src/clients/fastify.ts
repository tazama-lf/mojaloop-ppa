import { readFileSync } from 'node:fs';
import fastifySwagger from '@fastify/swagger';
import fastifySwaggerUi from '@fastify/swagger-ui';
import { Ajv } from 'ajv';
// ajv-formats' CJS default export isn't picked up cleanly under NodeNext ESM resolution - cast, not a behavior change.
import addFormatsPlugin from 'ajv-formats';
const addFormats = addFormatsPlugin as unknown as (ajv: Ajv) => Ajv;
import Fastify, { type FastifyInstance } from 'fastify';
import { configuration } from '../config.js';
import Routes from '../router.js';
import envelopeSchema from '../schemas/event-envelope.json' with { type: 'json' };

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

export default async function initializeFastifyClient(): Promise<FastifyInstance> {
  fastify = Fastify({
    logger: false,
    https: {
      cert: readFileSync(configuration.mtls.certPath),
      key: readFileSync(configuration.mtls.keyPath),
      ca: readFileSync(configuration.mtls.caPath),
      requestCert: true,
      rejectUnauthorized: true,
      minVersion: 'TLSv1.2',
    },
  });

  fastify.addSchema(eventEnvelopeSchema);
  fastify.setValidatorCompiler(({ schema }) => ajv.compile(schema));

  await fastify.register(fastifySwagger, {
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
  await fastify.register(fastifySwaggerUi, { routePrefix: '/documentation' });

  fastify.register(Routes);
  await fastify.ready();
  return fastify;
}

export async function destroyFastifyClient(): Promise<void> {
  await fastify.close();
}
