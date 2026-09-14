// Generates cch-ppa.postman_collection.json from the same
// src/schemas/ingress-examples.ts fixtures the Swagger docs use (US-PPA-01)
// - one source of truth, so the collection can't silently drift from what
// the OpenAPI doc shows or what translation.service.test.ts verifies
// field-by-field. Run `npm run build` first (reads from build/, not src/).
//
// Usage: node postman/generate-collection.mjs
import { writeFileSync } from 'node:fs';
import * as examples from '../build/schemas/ingress-examples.js';

const ppaIngress = (name, endpoint, envelope) => ({
  name,
  request: {
    method: 'POST',
    header: [{ key: 'Content-Type', value: 'application/json' }],
    body: { mode: 'raw', raw: JSON.stringify(envelope, null, 2) },
    url: { raw: `{{ppaBaseUrl}}/${endpoint}`, host: ['{{ppaBaseUrl}}'], path: [endpoint] },
  },
});

const authLogin = {
  name: 'Login (get a Tazama bearer token)',
  event: [
    {
      listen: 'test',
      script: {
        type: 'text/javascript',
        exec: [
          'if (pm.response.code === 200) {',
          '    pm.collectionVariables.set(\'tazamaToken\', pm.response.text().replace(/^"|"$/g, ""));',
          '}',
        ],
      },
    },
  ],
  request: {
    method: 'POST',
    header: [{ key: 'Content-Type', value: 'application/json' }],
    body: { mode: 'raw', raw: JSON.stringify({ username: '{{tazamaUsername}}', password: '{{tazamaPassword}}' }, null, 2) },
    url: { raw: '{{authServiceBaseUrl}}/v1/auth/login', host: ['{{authServiceBaseUrl}}'], path: ['v1', 'auth', 'login'] },
  },
};

const tmsEvaluate = (name, isoMessageType, body) => ({
  name,
  request: {
    method: 'POST',
    header: [
      { key: 'Content-Type', value: 'application/json' },
      { key: 'Authorization', value: 'Bearer {{tazamaToken}}' },
    ],
    body: { mode: 'raw', raw: JSON.stringify(body, null, 2) },
    url: {
      raw: `{{tmsBaseUrl}}/v1/evaluate/iso20022/${isoMessageType}`,
      host: ['{{tmsBaseUrl}}'],
      path: ['v1', 'evaluate', 'iso20022', isoMessageType],
    },
  },
});

const agt = { FinInstnId: { ClrSysMmbId: { MmbId: 'fsp' } } };
const samplePacs002 = {
  TxTp: 'pacs.002.001.12',
  FIToFIPmtSts: {
    GrpHdr: { MsgId: 'postman-sample', CreDtTm: new Date().toISOString() },
    TxInfAndSts: {
      OrgnlInstrId: 'i',
      OrgnlEndToEndId: 'e',
      TxSts: 'ACSC',
      ChrgsInf: [],
      AccptncDtTm: new Date().toISOString(),
      InstgAgt: agt,
      InstdAgt: agt,
    },
  },
};

const collection = {
  info: {
    name: 'CCH Payment Platform Adaptor (PPA)',
    description:
      'PPA ingress (US-PPA-01) plus the local Tazama test stack it dispatches to (US-PPA-13, see deploy/README.md). ' +
      'Ingress request bodies are the FSD §7 corridor capture verbatim - the same fixtures generate the Swagger examples ' +
      'and are what translation.service.test.ts verifies field-by-field.',
    schema: 'https://schema.getpostman.com/json/collection/v2.1.0/collection.json',
  },
  variable: [
    { key: 'ppaBaseUrl', value: 'http://localhost:3000' },
    { key: 'authServiceBaseUrl', value: 'http://localhost:3020' },
    { key: 'tmsBaseUrl', value: 'http://localhost:3000' },
    { key: 'tazamaUsername', value: '' },
    { key: 'tazamaPassword', value: '' },
    { key: 'tazamaToken', value: '' },
    { key: 'operatorBaseUrl', value: 'https://localhost:3010' },
    { key: 'dlqReplayId', value: 'REPLACE_WITH_ID' },
    { key: 'dlqReplayMsgType', value: 'request' },
  ],
  item: [
    {
      name: 'PPA - Health',
      item: [
        {
          name: 'Liveness',
          request: { method: 'GET', url: { raw: '{{ppaBaseUrl}}/health/live', host: ['{{ppaBaseUrl}}'], path: ['health', 'live'] } },
        },
        {
          name: 'Readiness',
          request: { method: 'GET', url: { raw: '{{ppaBaseUrl}}/health/ready', host: ['{{ppaBaseUrl}}'], path: ['health', 'ready'] } },
        },
      ],
    },
    {
      name: 'PPA - Ingress (US-PPA-01)',
      item: [
        ppaIngress('QUOTE - request (POST /quotes)', 'QUOTES', examples.quoteRequestExample),
        ppaIngress('QUOTE - callback (PUT /quotes/:id)', 'QUOTES', examples.quoteCallbackExample),
        ppaIngress('FXQUOTE - request (POST /fxQuotes)', 'FXQUOTES', examples.fxQuoteRequestExample),
        ppaIngress('FXQUOTE - callback (PUT /fxQuotes/:id)', 'FXQUOTES', examples.fxQuoteCallbackExample),
        ppaIngress('TRANSFER - prepare (POST /transfers)', 'TRANSFERS', examples.transferPrepareExample),
        ppaIngress('TRANSFER - fulfil (PUT /transfers/:id)', 'TRANSFERS', examples.transferFulfilExample),
        ppaIngress('FXTRANSFER - request (POST /fxTransfers)', 'FXTRANSFERS', examples.fxTransferRequestExample),
        ppaIngress('FXTRANSFER - callback (PUT /fxTransfers/:id)', 'FXTRANSFERS', examples.fxTransferCallbackExample),
      ],
    },
    {
      name: 'Tazama local test stack (US-PPA-13, see ../deploy)',
      item: [authLogin, tmsEvaluate('Evaluate pacs.002.001.12', 'pacs.002.001.12', samplePacs002)],
    },
    {
      name: 'PPA - Operator (US-PPA-15/17)',
      description:
        'mTLS-only listener (OPERATOR_PORT, default 3010) - a client certificate must be configured in Postman’s own ' +
        'Certificate manager (Settings → Certificates) for operatorBaseUrl, since client certs are not portable via a ' +
        'collection export. curl works without that setup: npm run curl:operator:replay (see package.json).',
      item: [
        {
          name: 'Replay a DLQ entry',
          request: {
            method: 'POST',
            header: [{ key: 'Content-Type', value: 'application/json' }],
            url: {
              raw: '{{operatorBaseUrl}}/dlq/{{dlqReplayId}}/{{dlqReplayMsgType}}/replay',
              host: ['{{operatorBaseUrl}}'],
              path: ['dlq', '{{dlqReplayId}}', '{{dlqReplayMsgType}}', 'replay'],
            },
            description:
              'id/msgType together identify the write_ahead row (keyed by both, not id alone - a request and its ' +
              'callback can share the same id). Outcome in the response body: resumed | failed (200), notFound (404), ' +
              'notFailed - not a DLQ entry (409), deferred - PPA→TMS circuit breaker open, retry shortly (503).',
          },
        },
      ],
    },
  ],
};

writeFileSync(new URL('./cch-ppa.postman_collection.json', import.meta.url), JSON.stringify(collection, null, 2) + '\n');
console.log('Wrote postman/cch-ppa.postman_collection.json');
