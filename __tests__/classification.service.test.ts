import { describe, expect, it } from '@jest/globals';
import { IsoMessageType } from '../src/interfaces/classification.js';
import { EventType, MsgType } from '../src/interfaces/event-envelope.js';
import { classifyCacheable, classifyTrigger, extractDirectAnchor } from '../src/services/classification.service.js';

// Real value from the DRPP corridor capture (01_MWK_to_ZMW_PRIMARY) - transactionId/transferId are identical on this golden path.
const ANCHOR = '01KZRP0E6JT2BX5EA20AQPTX6F';

describe('classification.service', () => {
  it.each([
    [EventType.Quote, MsgType.Request, IsoMessageType.Pain001],
    [EventType.Quote, MsgType.Callback, IsoMessageType.Pain013],
    [EventType.Transfer, MsgType.Request, IsoMessageType.Pacs008],
    [EventType.Transfer, MsgType.Callback, IsoMessageType.Pacs002],
  ])('classifies %s + %s as a trigger producing %s', (eventType, msgType, isoMessageType) => {
    expect(classifyTrigger({ eventType, msgType })).toEqual({ isoMessageType });
  });

  it.each([
    [EventType.FxQuote, MsgType.Request],
    [EventType.FxQuote, MsgType.Callback],
    [EventType.FxTransfer, MsgType.Request],
    [EventType.FxTransfer, MsgType.Callback],
  ])('classifies %s + %s as not a trigger', (eventType, msgType) => {
    expect(classifyTrigger({ eventType, msgType })).toBeNull();
  });

  describe('extractDirectAnchor', () => {
    it('reads TRANSFER request anchor from envelope.id directly', () => {
      const envelope = { eventType: EventType.Transfer, msgType: MsgType.Request, id: ANCHOR, body: {} };
      expect(extractDirectAnchor(envelope)).toBe(ANCHOR);
    });

    it('reads TRANSFER callback anchor from envelope.id directly', () => {
      const envelope = { eventType: EventType.Transfer, msgType: MsgType.Callback, id: ANCHOR, body: {} };
      expect(extractDirectAnchor(envelope)).toBe(ANCHOR);
    });

    it('reads QUOTE request anchor from body.CdtTrfTxInf.PmtId.EndToEndId (real DRPP field path)', () => {
      const envelope = {
        eventType: EventType.Quote,
        msgType: MsgType.Request,
        id: 'quote-id-1',
        body: { CdtTrfTxInf: { PmtId: { EndToEndId: ANCHOR, TxId: 'quote-id-1' } } },
      };
      expect(extractDirectAnchor(envelope)).toBe(ANCHOR);
    });

    it('cannot resolve QUOTE callback directly - the real capture confirms no anchor field exists in this envelope', () => {
      const envelope = {
        eventType: EventType.Quote,
        msgType: MsgType.Callback,
        id: 'quote-id-1',
        body: { CdtTrfTxInf: { PmtId: { TxId: 'quote-id-1' } } },
      };
      expect(extractDirectAnchor(envelope)).toBeUndefined();
    });

    it.each([MsgType.Request, MsgType.Callback])('reads FXQUOTE %s anchor from body.CdtTrfTxInf.PmtId.EndToEndId', (msgType) => {
      const envelope = {
        eventType: EventType.FxQuote,
        msgType,
        id: 'conversion-id-1',
        body: { CdtTrfTxInf: { PmtId: { EndToEndId: ANCHOR } } },
      };
      expect(extractDirectAnchor(envelope)).toBe(ANCHOR);
    });

    it('reads FXTRANSFER request/prepare anchor from body.CdtTrfTxInf.PmtId.EndToEndId', () => {
      const envelope = {
        eventType: EventType.FxTransfer,
        msgType: MsgType.Request,
        id: 'commit-id-1',
        body: { CdtTrfTxInf: { PmtId: { EndToEndId: ANCHOR } } },
      };
      expect(extractDirectAnchor(envelope)).toBe(ANCHOR);
    });

    it('cannot resolve FXTRANSFER callback directly - not yet implemented, same shape of gap as QUOTE callback', () => {
      const envelope = { eventType: EventType.FxTransfer, msgType: MsgType.Callback, id: 'commit-id-1', body: {} };
      expect(extractDirectAnchor(envelope)).toBeUndefined();
    });

    it('returns undefined when the expected path is missing entirely', () => {
      const envelope = { eventType: EventType.Quote, msgType: MsgType.Request, id: 'quote-id-1', body: {} };
      expect(extractDirectAnchor(envelope)).toBeUndefined();
    });
  });

  describe('classifyCacheable', () => {
    it('classifies QUOTE request under the quote field', () => {
      const body = { foo: 'bar' };
      expect(classifyCacheable({ eventType: EventType.Quote, msgType: MsgType.Request, body })).toEqual({ field: 'quote', data: body });
    });

    it('classifies QUOTE callback under the quoteCallback field', () => {
      const body = { foo: 'bar' };
      expect(classifyCacheable({ eventType: EventType.Quote, msgType: MsgType.Callback, body })).toEqual({
        field: 'quoteCallback',
        data: body,
      });
    });

    it('classifies FXQUOTE request under the fxQuote field', () => {
      const body = { foo: 'bar' };
      expect(classifyCacheable({ eventType: EventType.FxQuote, msgType: MsgType.Request, body })).toEqual({ field: 'fxQuote', data: body });
    });

    it('classifies FXQUOTE callback under the fxQuoteCallback field', () => {
      const body = { foo: 'bar' };
      expect(classifyCacheable({ eventType: EventType.FxQuote, msgType: MsgType.Callback, body })).toEqual({
        field: 'fxQuoteCallback',
        data: body,
      });
    });

    it.each([MsgType.Request, MsgType.Callback])('classifies FXTRANSFER %s under the fxTransfer field', (msgType) => {
      const body = { foo: 'bar' };
      expect(classifyCacheable({ eventType: EventType.FxTransfer, msgType, body })).toEqual({ field: 'fxTransfer', data: body });
    });

    it.each([MsgType.Request, MsgType.Callback])(
      'classifies TRANSFER %s as null - touches the cache entry, contributes no named field',
      (msgType) => {
        expect(classifyCacheable({ eventType: EventType.Transfer, msgType, body: {} })).toBeNull();
      },
    );
  });
});
