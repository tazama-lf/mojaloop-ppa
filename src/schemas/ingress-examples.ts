import type { EventEnvelope } from '../interfaces/event-envelope.js';

/**
 * Swagger/Postman example envelopes for the four ingress endpoints
 * (US-PPA-01). Bodies are the FSD §7 corridor capture (DRPP-GP-01) verbatim,
 * not invented - the same fixtures already exercised in
 * `translation.service.test.ts`. `id`/`correlationId`/headers are
 * illustrative (MLA-generated in reality), chosen to stay internally
 * consistent with the corridor capture's own ids.
 *
 * One source of truth: `routes.ts`'s OpenAPI examples and the Postman
 * collection (`postman/cch-ppa.postman_collection.json`) both read from
 * here, so they can't drift apart from each other or from what's actually
 * verified in tests.
 */

const TRANSACTION_ID = '01K7EV9TNQ1VKX84N0GSQH6MDD';
const QUOTE_ID = '01K7EV9X2K4F8J90ZWMRHDNCZN';
const CONVERSION_REQUEST_ID = '01K7EV9VS1V41WTE9SC7JCGFZN';
const COMMIT_REQUEST_ID = '01K7EV9VS1V41WTE9SC7JCGFZP';

// Real ILP v4 Prepare packet, base64url-encoded, built from the same decoded
// payload as the FSD §7 sample (round-trip verified in ilp.service.test.ts's
// pattern) - not the FSD's own truncated sample string, but genuinely
// decodable, unlike a hand-typed placeholder would be.
const TRANSFER_PREPARE_ILP_PACKET =
  'DIIC1gAAAAAAAAPoMjAyNTEwMTMxMzE1MTA1NDYAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA9nLmNvbWVzYS50YXphbWGCAopleUp4ZFc5MFpVbGtJam9pTURGTE4wVldPVmd5U3pSR09FbzVNRnBYVFZKSVJFNURXazRpTENKMGNtRnVjMkZqZEdsdmJrbGtJam9pTURGTE4wVldPVlJPVVRGV1MxZzRORTR3UjFOUlNEWk5SRVFpTENKMGNtRnVjMkZqZEdsdmJsUjVjR1VpT25zaWMyTmxibUZ5YVc4aU9pSlVVa0ZPVTBaRlVpSXNJbWx1YVhScFlYUnZjaUk2SWxCQldVVlNJaXdpYVc1cGRHbGhkRzl5Vkhsd1pTSTZJa05QVGxOVlRVVlNJbjBzSW5CaGVXVmxJanA3SW5CaGNuUjVTV1JKYm1adklqcDdJbkJoY25SNVNXUlVlWEJsSWpvaVRWTkpVMFJPSWl3aWNHRnlkSGxKWkdWdWRHbG1hV1Z5SWpvaU1UWTJOalUxTlRFd01ERWlMQ0ptYzNCSlpDSTZJblJsYzNRdGVtMTNMV1JtYzNBaWZYMHNJbkJoZVdWeUlqcDdJbkJoY25SNVNXUkpibVp2SWpwN0luQmhjblI1U1dSVWVYQmxJam9pVFZOSlUwUk9JaXdpY0dGeWRIbEpaR1Z1ZEdsbWFXVnlJam9pTVRZMk5qVTFOVEV3TURJaUxDSm1jM0JKWkNJNkluUmxjM1F0YlhkckxXUm1jM0FpZlN3aWJtRnRaU0k2SWtScGMzQnNZWGt0VkdWemRDSjlMQ0psZUhCcGNtRjBhVzl1SWpvaU1qQXlOUzB4TUMweE0xUXhNem94TlRvd09DNHpPRFJhSWl3aVlXMXZkVzUwSWpwN0ltRnRiM1Z1ZENJNklqRWlMQ0pqZFhKeVpXNWplU0k2SWxwTlZ5SjlmUQ';

const timestamp = (iso: string): string => iso;

export const quoteRequestExample: EventEnvelope = {
  msgType: 'request' as EventEnvelope['msgType'],
  eventType: 'QUOTE' as EventEnvelope['eventType'],
  id: QUOTE_ID,
  correlationId: 'corr-01K7EV9X2K4F8J90ZWMRHDNCZN',
  'fspiop-source': 'test-mwk-dfsp',
  'fspiop-destination': 'test-zmw-dfsp',
  timestamp: timestamp('2025-10-13T13:14:06.000Z'),
  body: {
    quoteId: QUOTE_ID,
    transactionId: TRANSACTION_ID,
    amountType: 'SEND',
    amount: { currency: 'ZMW', amount: '1' },
    expiration: '2025-10-13T13:15:07.827Z',
    payer: {
      partyIdInfo: { partyIdType: 'MSISDN', partyIdentifier: '16665551002', fspId: 'test-mwk-dfsp' },
      personalInfo: {
        complexName: { firstName: 'Firstname-Test', middleName: 'Middlename-Test', lastName: 'Lastname-Test' },
        dateOfBirth: '1984-01-01',
      },
      name: 'Display-Test',
    },
    payee: {
      partyIdInfo: { partyIdType: 'MSISDN', partyIdentifier: '16665551001', fspId: 'test-zmw-dfsp' },
    },
    transactionType: { scenario: 'TRANSFER', initiator: 'PAYER', initiatorType: 'CONSUMER' },
    note: 'test',
  },
};

export const quoteCallbackExample: EventEnvelope = {
  msgType: 'callback' as EventEnvelope['msgType'],
  eventType: 'QUOTE' as EventEnvelope['eventType'],
  id: QUOTE_ID,
  correlationId: 'corr-01K7EV9X2K4F8J90ZWMRHDNCZN',
  'fspiop-source': 'test-zmw-dfsp',
  'fspiop-destination': 'test-mwk-dfsp',
  timestamp: timestamp('2025-10-13T13:14:08.500Z'),
  body: {
    expiration: '2025-10-13T13:15:08.384Z',
    transferAmount: { currency: 'ZMW', amount: '1' },
    payeeReceiveAmount: { currency: 'ZMW', amount: '1' },
    payeeFspFee: { currency: 'ZMW', amount: '0' },
    ilpPacket: TRANSFER_PREPARE_ILP_PACKET,
    condition: 'Nmpa2EFi8gJOxJo4TLvmiYXrdrD9rIlGDPaPGUO2P1I',
    extensionList: {
      extension: [
        { key: 'GrpHdr.MsgId', value: '01K7EV9XM2F00J5V4PZQTKFE38' },
        { key: 'GrpHdr.CreDtTm', value: '2025-10-13T13:14:08.386Z' },
        { key: 'GrpHdr.SttlmInf.SttlmMtd', value: 'CLRG' },
        { key: 'CdtTrfTxInf.ChrgBr', value: 'CRED' },
      ],
    },
  },
};

export const fxQuoteRequestExample: EventEnvelope = {
  msgType: 'request' as EventEnvelope['msgType'],
  eventType: 'FXQUOTE' as EventEnvelope['eventType'],
  id: CONVERSION_REQUEST_ID,
  correlationId: 'corr-01K7EV9VS1V41WTE9SC7JCGFZN',
  'fspiop-source': 'test-mwk-dfsp',
  'fspiop-destination': 'test-fxp',
  timestamp: timestamp('2025-10-13T13:14:05.500Z'),
  body: {
    conversionRequestId: CONVERSION_REQUEST_ID,
    conversionTerms: {
      conversionId: '01K7EV9VS1V41WTE9SC7JCGFZP',
      initiatingFsp: 'test-mwk-dfsp',
      determiningTransferId: TRANSACTION_ID,
      counterPartyFsp: 'test-fxp',
      amountType: 'SEND',
      sourceAmount: { currency: 'MWK', amount: '60' },
      targetAmount: { currency: 'ZMW' },
      expiration: '2025-10-13T13:15:06.497Z',
    },
  },
};

export const fxQuoteCallbackExample: EventEnvelope = {
  msgType: 'callback' as EventEnvelope['msgType'],
  eventType: 'FXQUOTE' as EventEnvelope['eventType'],
  id: CONVERSION_REQUEST_ID,
  correlationId: 'corr-01K7EV9VS1V41WTE9SC7JCGFZN',
  'fspiop-source': 'test-fxp',
  'fspiop-destination': 'test-mwk-dfsp',
  timestamp: timestamp('2025-10-13T13:14:07.200Z'),
  body: {
    condition: 'jp435ANRB6qXpvZVPFfyTHwOfK0mq2xvkegWPe0w0d4',
    conversionTerms: {
      conversionId: '01K7EV9VS1V41WTE9SC7JCGFZP',
      determiningTransferId: TRANSACTION_ID,
      initiatingFsp: 'test-mwk-dfsp',
      counterPartyFsp: 'test-fxp',
      sourceAmount: { currency: 'MWK', amount: '60' },
      targetAmount: { currency: 'ZMW', amount: '1' },
      expiration: '2025-10-13T13:15:06.497Z',
      amountType: 'SEND',
      extensionList: {
        extension: [
          { key: 'GrpHdr.MsgId', value: '01K7EV9WDBJ06TM3HY901Q63P8' },
          { key: 'GrpHdr.CreDtTm', value: '2025-10-13T13:14:07.147Z' },
          { key: 'GrpHdr.SttlmInf.SttlmMtd', value: 'CLRG' },
        ],
      },
    },
  },
};

export const transferPrepareExample: EventEnvelope = {
  msgType: 'request' as EventEnvelope['msgType'],
  eventType: 'TRANSFER' as EventEnvelope['eventType'],
  id: TRANSACTION_ID,
  correlationId: 'corr-01K7EV9TNQ1VKX84N0GSQH6MDD',
  'fspiop-source': 'test-mwk-dfsp',
  'fspiop-destination': 'test-zmw-dfsp',
  timestamp: timestamp('2025-10-13T13:14:10.500Z'),
  body: {
    transferId: TRANSACTION_ID,
    payeeFsp: 'test-zmw-dfsp',
    payerFsp: 'test-mwk-dfsp',
    amount: { currency: 'ZMW', amount: '1' },
    ilpPacket: TRANSFER_PREPARE_ILP_PACKET,
    condition: 'Nmpa2EFi8gJOxJo4TLvmiYXrdrD9rIlGDPaPGUO2P1I',
    expiration: '2025-10-13T13:15:10.546Z',
    extensionList: {
      extension: [
        { key: 'CdtTrfTxInf.Cdtr.Id.PrvtId.Othr.SchmeNm.Prtry', value: 'MSISDN' },
        { key: 'CdtTrfTxInf.Cdtr.Id.PrvtId.Othr.Id', value: '16665551001' },
        { key: 'CdtTrfTxInf.CdtrAgt.FinInstnId.Othr.Id', value: 'test-zmw-dfsp' },
      ],
    },
  },
};

export const transferFulfilExample: EventEnvelope = {
  msgType: 'callback' as EventEnvelope['msgType'],
  eventType: 'TRANSFER' as EventEnvelope['eventType'],
  id: TRANSACTION_ID,
  correlationId: 'corr-01K7EV9TNQ1VKX84N0GSQH6MDD',
  'fspiop-source': 'test-zmw-dfsp',
  'fspiop-destination': 'test-mwk-dfsp',
  timestamp: timestamp('2025-10-13T13:14:11.400Z'),
  body: {
    fulfilment: 'o4qka6jlUcYxhOakMAQ6tNe-KoqCBXkWEb9m981F_Sc',
    completedTimestamp: '2025-10-13T13:14:11.252Z',
    transferState: 'COMMITTED',
    extensionList: {
      extension: [
        { key: 'GrpHdr.MsgId', value: '01K7EVA0DTXE0B1GCTZ744Y2PD' },
        { key: 'GrpHdr.CreDtTm', value: '2025-10-13T13:14:11.258Z' },
      ],
    },
  },
};

export const fxTransferRequestExample: EventEnvelope = {
  msgType: 'request' as EventEnvelope['msgType'],
  eventType: 'FXTRANSFER' as EventEnvelope['eventType'],
  id: COMMIT_REQUEST_ID,
  correlationId: 'corr-01K7EV9VS1V41WTE9SC7JCGFZP',
  'fspiop-source': 'test-mwk-dfsp',
  'fspiop-destination': 'test-fxp',
  timestamp: timestamp('2025-10-13T13:14:09.000Z'),
  body: {
    determiningTransferId: TRANSACTION_ID,
    initiatingFsp: 'test-mwk-dfsp',
    counterPartyFsp: 'test-fxp',
    sourceAmount: { currency: 'MWK', amount: '60' },
    targetAmount: { currency: 'ZMW', amount: '1' },
    expiration: '2025-10-13T13:15:09.272Z',
    amountType: 'SEND',
    condition: 'jp435ANRB6qXpvZVPFfyTHwOfK0mq2xvkegWPe0w0d4',
    commitRequestId: COMMIT_REQUEST_ID,
  },
};

export const fxTransferCallbackExample: EventEnvelope = {
  msgType: 'callback' as EventEnvelope['msgType'],
  eventType: 'FXTRANSFER' as EventEnvelope['eventType'],
  id: COMMIT_REQUEST_ID,
  correlationId: 'corr-01K7EV9VS1V41WTE9SC7JCGFZP',
  'fspiop-source': 'test-fxp',
  'fspiop-destination': 'test-mwk-dfsp',
  timestamp: timestamp('2025-10-13T13:14:10.000Z'),
  body: {
    fulfilment: '4nqWiu-ARrNqM3W_GknieZcPMIFVS34SoBTwk7y43E8',
    completedTimestamp: '2025-10-13T13:14:09.957Z',
    conversionState: 'RESERVED',
    extensionList: {
      extension: [
        { key: 'GrpHdr.MsgId', value: '01K7EV9Z5AG750EZJT22PZ0ZAA' },
        { key: 'GrpHdr.CreDtTm', value: '2025-10-13T13:14:09.962Z' },
      ],
    },
  },
};
