import Fastify, { type FastifyInstance } from 'fastify';
import { configuration } from '../config.js';
import { loggerService } from '../logger.js';
import { registry } from '../services/metrics.service.js';

/**
 * Prometheus scrape endpoint - a separate listener from the mTLS ingress
 * Fastify instance (`clients/fastify.ts`), not a route on it. See
 * `interfaces/config.ts`'s `MetricsConfig` doc comment for why: Prometheus
 * scrapes over the cluster-internal network, never through the public load
 * balancer MLA's traffic uses, so this is plain HTTP, secured by network
 * segmentation rather than mTLS.
 */

let server: FastifyInstance;

/** Builds and readies the metrics app without binding a port, so tests can `inject()` against it directly. */
export async function buildMetricsApp(): Promise<FastifyInstance> {
  const app = Fastify({ logger: false });

  app.get('/metrics', async (_req, reply) => {
    await reply.header('Content-Type', registry.contentType).send(await registry.metrics());
  });

  await app.ready();
  return await app;
}

// Real listen/close - covered by a real smoke test (docker-compose), not
// unit tests, same as `clients/fastify.ts`'s equivalents.
/* istanbul ignore next */
export async function initializeMetricsServer(): Promise<FastifyInstance> {
  server = await buildMetricsApp();
  await server.listen({ port: configuration.metrics.port, host: configuration.metrics.host });
  loggerService.log(`Metrics server listening on ${configuration.metrics.host}:${configuration.metrics.port}`, 'initializeMetricsServer');
  return server;
}

/* istanbul ignore next */
export async function destroyMetricsServer(): Promise<void> {
  await server.close();
}
