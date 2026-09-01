import pino, { type Logger } from 'pino';
import { configuration } from './config.js';

/** Thin wrapper over pino exposing a consistent log/warn/debug/error surface across the app. */
export class LoggerService {
  private readonly logger: Logger;

  constructor(name: string) {
    this.logger = pino({
      name,
      level: configuration.logLevel,
      ...(configuration.logPretty ? { transport: { target: 'pino-pretty', options: { translateTime: 'SYS:standard' } } } : {}),
    });
  }

  log(message: string, serviceOperation?: string): void {
    this.logger.info({ serviceOperation }, message);
  }

  warn(message: string, serviceOperation?: string): void {
    this.logger.warn({ serviceOperation }, message);
  }

  debug(message: string, serviceOperation?: string): void {
    this.logger.debug({ serviceOperation }, message);
  }

  error(message: string | Error, error?: unknown, serviceOperation?: string): void {
    const text = message instanceof Error ? message.message : message;
    this.logger.error({ err: error ?? (message instanceof Error ? message : undefined), serviceOperation }, text);
  }
}

export const loggerService = new LoggerService(configuration.functionName);
