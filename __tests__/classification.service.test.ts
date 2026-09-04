import { describe, expect, it } from '@jest/globals';
import { IsoMessageType } from '../src/interfaces/classification.js';
import { EventType, MsgType } from '../src/interfaces/event-envelope.js';
import { classifyTrigger } from '../src/services/classification.service.js';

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
});
