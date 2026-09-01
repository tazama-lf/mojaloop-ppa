/**
 * The Event Envelope - the wire contract between MLA and PPA. The ajv schema
 * in `src/schemas/event-envelope.json` is the enforcing copy for ingress.
 */

export enum MsgType {
  Request = 'request',
  Callback = 'callback',
}

export enum EventType {
  Quote = 'QUOTE',
  FxQuote = 'FXQUOTE',
  Transfer = 'TRANSFER',
  FxTransfer = 'FXTRANSFER',
}

export interface EventEnvelope {
  msgType: MsgType;
  eventType: EventType;
  /** Business identifier for this transaction leg: quoteId | conversionRequestId | transferId | commitRequestId, by eventType. */
  id: string;
  /** MLA-generated technical trace id, distinct from `id`. */
  correlationId: string;
  'fspiop-source': string;
  'fspiop-destination'?: string;
  body: Record<string, unknown>;
  timestamp: string;
  error?: {
    code: string;
    description: string;
  };
}
