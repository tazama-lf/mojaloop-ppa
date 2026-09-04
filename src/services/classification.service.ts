import { EventType, MsgType, type EventEnvelope } from '../interfaces/event-envelope.js';
import { IsoMessageType, type TriggerClassification } from '../interfaces/classification.js';

/**
 * Trigger classification (US-PPA-05, partial - trigger/isoMessageType slice
 * only). Source: FSD §6.4.1's classification table, reconciled against
 * PPA's actual envelope shape - the FSD's "final-state event
 * (fulfil/notification)" and "error callback" rows both collapse into
 * TRANSFER + callback here, since there is no separate notification
 * endpoint/eventType on the wire (confirmed by `cch-mla-user-stories.md`
 * US-MLA-06) and an error is carried on `envelope.error`, not a distinct
 * `msgType`.
 *
 * FXQUOTE/FXTRANSFER are enrichment/correlation-only (FSD §6.4.1) and never
 * trigger a message - US-PPA-04's idempotency check does not apply to them.
 */
const TRIGGER_ISO_MESSAGE_TYPE: Readonly<Partial<Record<EventType, Partial<Record<MsgType, IsoMessageType>>>>> = {
  [EventType.Quote]: {
    [MsgType.Request]: IsoMessageType.Pain001,
    [MsgType.Callback]: IsoMessageType.Pain013,
  },
  [EventType.Transfer]: {
    [MsgType.Request]: IsoMessageType.Pacs008,
    [MsgType.Callback]: IsoMessageType.Pacs002,
  },
};

export function classifyTrigger(envelope: Pick<EventEnvelope, 'eventType' | 'msgType'>): TriggerClassification {
  const isoMessageType = TRIGGER_ISO_MESSAGE_TYPE[envelope.eventType]?.[envelope.msgType];
  return isoMessageType === undefined ? null : { isoMessageType };
}
