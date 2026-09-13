import { beforeEach, describe, expect, it, jest } from '@jest/globals';

process.env.TMS_AUTH_LOGIN_URL = 'http://auth-service.test/v1/auth/login';
process.env.TMS_AUTH_USERNAME = 'tms-user';
process.env.TMS_AUTH_PASSWORD = 'tms-password';

const { getBearerToken, resetBearerTokenCache } = await import('../src/services/auth.service.js');

const SECONDS_PER_MS = 1000;
const ONE_HOUR_SECONDS = 3600;

/** A real (unsigned-signature-irrelevant) JWT shape - `getBearerToken` only ever decodes the payload, never verifies it. */
function fakeJwt(expiresInSeconds: number): string {
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const exp = Math.floor(Date.now() / SECONDS_PER_MS) + expiresInSeconds;
  const payload = Buffer.from(JSON.stringify({ sub: 'tms-user', exp })).toString('base64url');
  return `${header}.${payload}.fake-signature`;
}

describe('auth.service (US-PPA-13)', () => {
  beforeEach(() => {
    resetBearerTokenCache();
  });

  it('logs in against auth-service with the configured username/password and returns the token', async () => {
    const token = fakeJwt(ONE_HOUR_SECONDS);
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(JSON.stringify(token))));

    const result = await getBearerToken(fetchImpl);

    expect(result).toBe(token);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://auth-service.test/v1/auth/login');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body as string)).toEqual({ username: 'tms-user', password: 'tms-password' });
  });

  it('handles a bare (non-JSON-quoted) text response body, not just a JSON-quoted string', async () => {
    const token = fakeJwt(ONE_HOUR_SECONDS);
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(token)));

    await expect(getBearerToken(fetchImpl)).resolves.toBe(token);
  });

  it('caches the token and does not log in again while it is still valid', async () => {
    const token = fakeJwt(ONE_HOUR_SECONDS);
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(JSON.stringify(token))));

    await getBearerToken(fetchImpl);
    await getBearerToken(fetchImpl);
    await getBearerToken(fetchImpl);

    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('refreshes proactively once the cached token is within the refresh skew of its own exp claim', async () => {
    const REFRESH_SKEW_SECONDS = 30;
    const almostExpired = fakeJwt(REFRESH_SKEW_SECONDS - 1);
    const fresh = fakeJwt(ONE_HOUR_SECONDS);
    const fetchImpl = jest
      .fn<() => Promise<Response>>()
      .mockResolvedValueOnce(new Response(JSON.stringify(almostExpired)))
      .mockResolvedValueOnce(new Response(JSON.stringify(fresh)));

    const first = await getBearerToken(fetchImpl);
    const second = await getBearerToken(fetchImpl);

    expect(first).toBe(almostExpired);
    expect(second).toBe(fresh);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it('deduplicates concurrent logins into a single auth-service call', async () => {
    const token = fakeJwt(ONE_HOUR_SECONDS);
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(JSON.stringify(token))));

    const [a, b, c] = await Promise.all([getBearerToken(fetchImpl), getBearerToken(fetchImpl), getBearerToken(fetchImpl)]);

    expect([a, b, c]).toEqual([token, token, token]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('throws when auth-service responds with a non-2xx status, without caching anything', async () => {
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(null, { status: 401 })));

    await expect(getBearerToken(fetchImpl)).rejects.toThrow('auth-service login failed: 401');
  });

  it('falls back to the configured TTL when the token has no decodable exp claim', async () => {
    const opaqueToken = 'not-a-jwt';
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(JSON.stringify(opaqueToken))));

    await expect(getBearerToken(fetchImpl)).resolves.toBe(opaqueToken);
    // Second call still hits the cache (fallback TTL, default 5 minutes, hasn't elapsed) - not a second login.
    await getBearerToken(fetchImpl);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
