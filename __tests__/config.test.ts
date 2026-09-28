import { afterAll, beforeEach, describe, expect, it, jest } from '@jest/globals';

describe('config', () => {
  const ORIGINAL_ENV = process.env;

  beforeEach(() => {
    jest.resetModules();
    // Hermetic against whatever the developer's local .env happens to hold -
    // dotenv/config (setupFiles) has already loaded it into process.env by
    // this point.
    process.env = { ...ORIGINAL_ENV, NODE_ENV: 'test' };
  });

  afterAll(() => {
    process.env = ORIGINAL_ENV;
  });

  it('falls back to defaults when optional variables are unset', async () => {
    delete process.env.PORT;
    delete process.env.LOG_PRETTY;
    const { configuration } = await import('../src/config.js');
    expect(configuration.port).toBe(3002);
    expect(configuration.logPretty).toBe(false);
  });

  it('parses a numeric override', async () => {
    process.env.PORT = '4000';
    const { configuration } = await import('../src/config.js');
    expect(configuration.port).toBe(4000);
  });

  it('throws at load time when PORT is not a number', async () => {
    process.env.PORT = 'not-a-number';
    await expect(import('../src/config.js')).rejects.toThrow('must be a number');
  });
});
