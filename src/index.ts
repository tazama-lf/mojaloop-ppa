import type { FastifyInstance } from 'fastify';
import { destroyCacheClient, initializeCacheClient } from './clients/cache.js';
import initializeFastifyClient, { destroyFastifyClient } from './clients/fastify.js';
import { destroyMetricsServer, initializeMetricsServer } from './clients/metrics-server.js';
import { destroyPostgresClient, initializePostgresClient } from './clients/postgres.js';
import { configuration } from './config.js';
import type { EventEnvelope } from './interfaces/event-envelope.js';
import { loggerService } from './logger.js';
import { sweepPendingEntries } from './services/write-ahead.service.js';

const EXIT_CODE_OK = 0;
const EXIT_CODE_ERROR = 1;

let fastify: FastifyInstance;

// TODO(Epic 7): replace with the real validate/dedupe/correlate/translate/
// send-to-TMS pipeline once it exists. Until then every sweep attempt fails
// on purpose - a crash-orphaned entry correctly converges to the DLQ after
// `sweepMaxAttempts` restarts rather than being silently marked complete
// without ever actually being processed.
const reprocess = async (_envelope: EventEnvelope): Promise<void> => {
  await Promise.reject(new Error('Epic 7 processing pipeline is not implemented yet'));
};

export const runServer = async (): Promise<void> => {
  await Promise.all([initializePostgresClient(), initializeCacheClient()]);
  await sweepPendingEntries(reprocess);
  await initializeMetricsServer();
  fastify = await initializeFastifyClient();
  await fastify.listen({ port: configuration.port, host: configuration.host });
  loggerService.log(`Fastify listening on ${configuration.host}:${configuration.port}`, 'runServer');
};

const shutdown = async (signal: string): Promise<void> => {
  loggerService.log(`Received ${signal}, shutting down`, 'shutdown');
  try {
    await Promise.all([destroyFastifyClient(), destroyMetricsServer()]);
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
