import { describe, expect, it, jest } from '@jest/globals';
import type { Agent } from 'undici';
import { IsoMessageType } from '../src/interfaces/classification.js';

const { postToTms } = await import('../src/clients/tms.js');

/** A fake dispatcher - `postToTms` never inspects it, only threads it through to `fetchImpl`. */
const fakeDispatcherFactory = (): Agent => ({}) as Agent;
const fakeGetBearerTokenFn = async (): Promise<string> => await Promise.resolve('fake-token');

describe('clients/tms (US-PPA-13)', () => {
  it('classifies a 2xx response as success', async () => {
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(null, { status: 200 })));
    const outcome = await postToTms(
      IsoMessageType.Pain001,
      { TxTp: 'pain.001.001.11' },
      { fetchImpl, dispatcherFactory: fakeDispatcherFactory, getBearerTokenFn: fakeGetBearerTokenFn },
    );
    expect(outcome).toEqual({ kind: 'success' });
  });

  it('POSTs to the version-pinned endpoint with Content-Type/Authorization headers and a JSON body', async () => {
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(null, { status: 200 })));
    await postToTms(
      IsoMessageType.Pacs002,
      { TxTp: 'pacs.002.001.12' },
      { fetchImpl, dispatcherFactory: fakeDispatcherFactory, getBearerTokenFn: fakeGetBearerTokenFn },
    );

    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toContain('/v1/evaluate/iso20022/pacs.002.001.12');
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>)['Content-Type']).toBe('application/json');
    expect((init.headers as Record<string, string>).Authorization).toBe('Bearer fake-token');
    expect(init.body).toBe(JSON.stringify({ TxTp: 'pacs.002.001.12' }));
  });

  it('classifies a 4xx response as client-error', async () => {
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(null, { status: 400 })));
    const outcome = await postToTms(
      IsoMessageType.Pacs008,
      {},
      { fetchImpl, dispatcherFactory: fakeDispatcherFactory, getBearerTokenFn: fakeGetBearerTokenFn },
    );
    expect(outcome).toEqual({ kind: 'client-error', status: 400, description: 'TMS returned 400' });
  });

  it('classifies a 5xx response as server-error', async () => {
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(null, { status: 503 })));
    const outcome = await postToTms(
      IsoMessageType.Pacs008,
      {},
      { fetchImpl, dispatcherFactory: fakeDispatcherFactory, getBearerTokenFn: fakeGetBearerTokenFn },
    );
    expect(outcome).toEqual({ kind: 'server-error', status: 503, description: 'TMS returned 503' });
  });

  it('classifies a network/timeout exception as server-error, without throwing', async () => {
    const fetchImpl = jest.fn(async () => await Promise.reject(new Error('fetch failed')));
    const outcome = await postToTms(
      IsoMessageType.Pain013,
      {},
      { fetchImpl, dispatcherFactory: fakeDispatcherFactory, getBearerTokenFn: fakeGetBearerTokenFn },
    );
    expect(outcome).toEqual({ kind: 'server-error', description: 'fetch failed' });
  });

  it('handles a thrown non-Error rejection without crashing', async () => {
    const fetchImpl = jest.fn(async () => await Promise.reject('boom'));
    const outcome = await postToTms(
      IsoMessageType.Pain013,
      {},
      { fetchImpl, dispatcherFactory: fakeDispatcherFactory, getBearerTokenFn: fakeGetBearerTokenFn },
    );
    expect(outcome).toEqual({ kind: 'server-error', description: 'boom' });
  });

  it('classifies a getBearerTokenFn failure as server-error (retryable, breaker-counted) rather than an unhandled exception, and never sends an unauthenticated request', async () => {
    const fetchImpl = jest.fn(async () => await Promise.resolve(new Response(null, { status: 200 })));
    const failingAuth = async (): Promise<string> => await Promise.reject(new Error('auth-service unreachable'));
    const outcome = await postToTms(
      IsoMessageType.Pain001,
      {},
      { fetchImpl, dispatcherFactory: fakeDispatcherFactory, getBearerTokenFn: failingAuth },
    );
    expect(outcome).toEqual({ kind: 'server-error', description: 'auth-service unreachable' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
