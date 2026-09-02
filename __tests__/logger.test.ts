import { describe, expect, it } from '@jest/globals';
import { loggerService } from '../src/logger.js';

describe('logger', () => {
  it('log/warn/debug do not throw', () => {
    expect(() => {
      loggerService.log('hello', 'test');
      loggerService.warn('careful', 'test');
      loggerService.debug('details', 'test');
    }).not.toThrow();
  });

  it('error accepts a string message with an optional cause', () => {
    expect(() => {
      loggerService.error('something broke', new Error('cause'), 'test');
    }).not.toThrow();
  });

  it('error accepts an Error as the message itself', () => {
    expect(() => {
      loggerService.error(new Error('boom'));
    }).not.toThrow();
  });
});
