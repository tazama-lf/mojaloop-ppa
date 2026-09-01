import type { FastifyInstance } from 'fastify';
import initializeFastifyClient, { destroyFastifyClient } from './clients/fastify.js';
import { configuration } from './config.js';
import { loggerService } from './logger.js';

const EXIT_CODE_OK = 0;
const EXIT_CODE_ERROR = 1;

let fastify: FastifyInstance;

export const runServer = async (): Promise<void> => {
  fastify = await initializeFastifyClient();
  await fastify.listen({ port: configuration.port, host: configuration.host });
  loggerService.log(`Fastify listening on ${configuration.host}:${configuration.port}`, 'runServer');
};

const shutdown = async (signal: string): Promise<void> => {
  loggerService.log(`Received ${signal}, shutting down`, 'shutdown');
  try {
    await destroyFastifyClient();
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
