import { beforeAll, describe, expect, it } from '@jest/globals';
import './helpers/ioredis-package-mock.js';
import { EventType, MsgType, type EventEnvelope } from '../src/interfaces/event-envelope.js';

const { initializeCacheClient, setIdMap } = await import('../src/clients/cache.js');
const { correlateEvent, resolveAnchor } = await import('../src/services/correlation.service.js');

const ANCHOR = '01KZRP0E6JT2BX5EA20AQPTX6F';

const baseEnvelope = (overrides: Partial<EventEnvelope>): EventEnvelope => ({
  msgType: MsgType.Request,
  eventType: EventType.Quote,
  id: 'quote-id-1',
  correlationId: 'corr-1',
  'fspiop-source': 'payerfsp',
  body: {},
  timestamp: new Date().toISOString(),
  ...overrides,
});

describe('correlation.service', () => {
  beforeAll(async () => {
    await initializeCacheClient();
  });

  describe('resolveAnchor', () => {
    it('resolves TRANSFER directly from envelope.id', async () => {
      const envelope = baseEnvelope({ eventType: EventType.Transfer, msgType: MsgType.Request, id: ANCHOR });
      expect(await resolveAnchor(envelope)).toBe(ANCHOR);
    });

    it('resolves QUOTE request directly from the body', async () => {
      const envelope = baseEnvelope({
        eventType: EventType.Quote,
        msgType: MsgType.Request,
        body: { CdtTrfTxInf: { PmtId: { EndToEndId: ANCHOR } } },
      });
      expect(await resolveAnchor(envelope)).toBe(ANCHOR);
    });

    it('resolves QUOTE callback via an id-map entry already set by the request', async () => {
      await setIdMap('quote', 'quote-id-already-mapped', ANCHOR);
      const envelope = baseEnvelope({ eventType: EventType.Quote, msgType: MsgType.Callback, id: 'quote-id-already-mapped' });
      expect(await resolveAnchor(envelope)).toBe(ANCHOR);
    });

    it('resolves QUOTE callback that arrives before its mapping - the mapping lands mid-retry', async () => {
      const quoteId = 'quote-id-race';
      const envelope = baseEnvelope({ eventType: EventType.Quote, msgType: MsgType.Callback, id: quoteId });

      const resolved = resolveAnchor(envelope);
      setTimeout(() => {
        void setIdMap('quote', quoteId, ANCHOR);
      }, 50);

      expect(await resolved).toBe(ANCHOR);
    });

    it('gives up after the retry budget when the mapping never arrives', async () => {
      const envelope = baseEnvelope({ eventType: EventType.Quote, msgType: MsgType.Callback, id: 'quote-id-never-mapped' });
      expect(await resolveAnchor(envelope)).toBeUndefined();
    }, 10_000);

    it('resolves FXTRANSFER callback via an id-map entry already set by the prepare leg - same mechanism as QUOTE', async () => {
      await setIdMap('fxtransfer', 'commit-id-already-mapped', ANCHOR);
      const envelope = baseEnvelope({ eventType: EventType.FxTransfer, msgType: MsgType.Callback, id: 'commit-id-already-mapped' });
      expect(await resolveAnchor(envelope)).toBe(ANCHOR);
    });

    it('gives up on FXTRANSFER callback after the retry budget when the mapping never arrives', async () => {
      const envelope = baseEnvelope({ eventType: EventType.FxTransfer, msgType: MsgType.Callback, id: 'commit-id-never-mapped' });
      expect(await resolveAnchor(envelope)).toBeUndefined();
    }, 10_000);
  });

  describe('correlateEvent', () => {
    it('merges a QUOTE request and establishes its id-map for the callback to use later', async () => {
      const anchor = `${ANCHOR}-e2e`;
      const envelope = baseEnvelope({
        id: 'quote-id-e2e',
        eventType: EventType.Quote,
        msgType: MsgType.Request,
        body: { CdtTrfTxInf: { PmtId: { EndToEndId: anchor } } },
      });

      const outcome = await correlateEvent(envelope);
      expect(outcome).toMatchObject({ merged: true, state: { key: anchor, quote: envelope.body } });

      const followUpCallback = baseEnvelope({
        id: 'quote-id-e2e',
        eventType: EventType.Quote,
        msgType: MsgType.Callback,
        body: { chrgBr: 'CRED' },
      });
      const callbackOutcome = await correlateEvent(followUpCallback);
      expect(callbackOutcome).toMatchObject({ merged: true, state: { key: anchor, quoteCallback: { chrgBr: 'CRED' } } });
    });

    it('merges an FXTRANSFER prepare and establishes its id-map for the callback to use later', async () => {
      const anchor = `${ANCHOR}-fxt-e2e`;
      const envelope = baseEnvelope({
        id: 'commit-id-e2e',
        eventType: EventType.FxTransfer,
        msgType: MsgType.Request,
        body: { CdtTrfTxInf: { PmtId: { EndToEndId: anchor } } },
      });

      const outcome = await correlateEvent(envelope);
      expect(outcome).toMatchObject({ merged: true, state: { key: anchor, fxTransfer: envelope.body } });

      const followUpCallback = baseEnvelope({ id: 'commit-id-e2e', eventType: EventType.FxTransfer, msgType: MsgType.Callback, body: {} });
      const callbackOutcome = await correlateEvent(followUpCallback);
      expect(callbackOutcome).toMatchObject({ merged: true, state: { key: anchor } });
    });

    it('reports merged: false when the anchor cannot be resolved', async () => {
      const envelope = baseEnvelope({ eventType: EventType.FxTransfer, msgType: MsgType.Callback, id: 'commit-id-unresolved' });
      expect(await correlateEvent(envelope)).toEqual({ merged: false, reason: 'anchor-unresolved' });
    });
  });
});
