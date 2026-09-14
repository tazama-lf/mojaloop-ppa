import type { FastifyInstance } from 'fastify';
import { destroyCacheClient, initializeCacheClient } from './clients/cache.js';
import initializeFastifyClient, { destroyFastifyClient } from './clients/fastify.js';
import { destroyMetricsServer, initializeMetricsServer } from './clients/metrics-server.js';
import { destroyOperatorServer, initializeOperatorServer } from './clients/operator.js';
import { destroyPostgresClient, initializePostgresClient } from './clients/postgres.js';
import { configuration } from './config.js';
import { loggerService } from './logger.js';
import {
  startCorrelationParkScheduler,
  startParkedCorrelationPurgeScheduler,
  stopCorrelationParkScheduler,
  stopParkedCorrelationPurgeScheduler,
} from './services/correlation-park.service.js';
import { processEnvelope } from './services/pipeline.service.js';
import { startDlqPurgeScheduler, stopDlqPurgeScheduler, sweepPendingEntries } from './services/write-ahead.service.js';

const EXIT_CODE_OK = 0;
const EXIT_CODE_ERROR = 1;

let fastify: FastifyInstance;

export const runServer = async (): Promise<void> => {
  await Promise.all([initializePostgresClient(), initializeCacheClient()]);
  await sweepPendingEntries(processEnvelope);
  startDlqPurgeScheduler();
  startCorrelationParkScheduler();
  startParkedCorrelationPurgeScheduler();
  await Promise.all([initializeMetricsServer(), initializeOperatorServer()]);
  fastify = await initializeFastifyClient();
  await fastify.listen({ port: configuration.port, host: configuration.host });
  loggerService.log(`Fastify listening on ${configuration.host}:${configuration.port}`, 'runServer');
};

const shutdown = async (signal: string): Promise<void> => {
  loggerService.log(`Received ${signal}, shutting down`, 'shutdown');
  try {
    stopDlqPurgeScheduler();
    stopCorrelationParkScheduler();
    stopParkedCorrelationPurgeScheduler();
    await Promise.all([destroyFastifyClient(), destroyMetricsServer(), destroyOperatorServer()]);
    await Promise.all([destroyPostgresClient(), destroyCacheClient()]);
  } catch (err) {
    loggerService.error('Error during shutdown', err, 'shutdown');
  }
  process.exit(EXIT_CODE_OK);
};

const onSignal = (signal: string) => (): void => {
  shutdown(signal).catch((err: unknown) => {
    loggerService.error(`Shutdown on ${signal} failed`, err, 'shutdown');
    process.exit(EXIT_CODE_ERROR);
  });
};

process.on('SIGTERM', onSignal('SIGTERM'));
process.on('SIGINT', onSignal('SIGINT'));

if (configuration.nodeEnv !== 'test') {
  (async () => {
    try {
      await runServer();
    } catch (err) {
      loggerService.error('Error while starting PPA', err);
      process.exit(EXIT_CODE_ERROR);
    }
  })();
}

export { configuration, fastify };
