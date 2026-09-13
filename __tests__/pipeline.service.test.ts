import { beforeEach, describe, expect, it } from '@jest/globals';
import './helpers/ioredis-package-mock.js';
import './helpers/tms-mock.js';
import { mockPool } from './helpers/postgres-mock.js';
import type { EventEnvelope } from '../src/interfaces/event-envelope.js';

const { initializeCacheClient } = await import('../src/clients/cache.js');
const { writeAhead } = await import('../src/services/write-ahead.service.js');
const { processEnvelope } = await import('../src/services/pipeline.service.js');

const baseEnvelope = (overrides: Partial<EventEnvelope>): EventEnvelope => ({
  msgType: 'request' as EventEnvelope['msgType'],
  eventType: 'QUOTE' as EventEnvelope['eventType'],
  id: 'id-1',
  correlationId: 'corr-1',
  'fspiop-source': 'payerfsp',
  body: {},
  timestamp: new Date().toISOString(),
  ...overrides,
});

const statusOf = async (id: string): Promise<string> => {
  const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', [id]);
  return rows[0]?.status;
};

const errorOf = async (id: string): Promise<{ code: string; description: string } | undefined> => {
  const { rows } = await mockPool.query('SELECT error FROM write_ahead WHERE id = $1', [id]);
  return rows[0]?.error;
};

describe('pipeline.service', () => {
  beforeEach(async () => {
    await initializeCacheClient();
    await mockPool.query('DELETE FROM write_ahead');
  });

  it('marks the entry failed when the correlation anchor cannot be resolved', async () => {
    // QUOTE request with no transactionId in body - extractDirectAnchor has nothing to read.
    const envelope = baseEnvelope({ id: 'quote-unresolvable', body: {} });
    await writeAhead(envelope);

    await processEnvelope(envelope);

    expect(await statusOf('quote-unresolvable')).toBe('failed');
  });

  it('resolves the entry for an enrichment-only event (no trigger) once cached', async () => {
    const envelope = baseEnvelope({
      id: 'fxquote-1',
      eventType: 'FXQUOTE' as EventEnvelope['eventType'],
      body: { conversionTerms: { determiningTransferId: 'anchor-fxq-1' } },
    });
    await writeAhead(envelope);

    await processEnvelope(envelope);

    expect(await statusOf('fxquote-1')).toBe('completed');
  });

  it('resolves the entry for a domestic TRANSFER without reaching the translation stub', async () => {
    const envelope = baseEnvelope({
      id: 'transfer-domestic-1',
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      body: {},
    });
    await writeAhead(envelope);

    await processEnvelope(envelope);

    expect(await statusOf('transfer-domestic-1')).toBe('completed');
  });

  it("dead-letters a cross-border TRANSFER whose assembled pacs.008 fails local schema validation (US-PPA-12) - today's real, already-documented gap", async () => {
    // Cross-border status isn't read from the TRANSFER's own body - it comes
    // from a *previously cached* FXTRANSFER's `determiningTransferId` under
    // the same anchor (discrimination.service.ts's `isCrossBorder`). Seed
    // that first, exactly as it would arrive on the wire.
    const fxTransfer = baseEnvelope({
      id: 'fxtransfer-crossborder-1',
      eventType: 'FXTRANSFER' as EventEnvelope['eventType'],
      body: { determiningTransferId: 'transfer-crossborder-1' },
    });
    await writeAhead(fxTransfer);
    await processEnvelope(fxTransfer);
    expect(await statusOf('fxtransfer-crossborder-1')).toBe('completed');

    const envelope = baseEnvelope({
      id: 'transfer-crossborder-1',
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      body: {},
    });
    await writeAhead(envelope);

    // No cached quote/quoteCallback here - this codebase's own pacs.008
    // mapping isn't schema-complete yet (README's US-PPA-10 Todos already
    // flag this), so validation genuinely fails - a real dead-letter, not a
    // retry candidate (see pipeline.service.ts's doc comment for why).
    await expect(processEnvelope(envelope)).resolves.toBeUndefined();
    expect(await statusOf('transfer-crossborder-1')).toBe('failed');
    expect(await errorOf('transfer-crossborder-1')).toMatchObject({ code: 'LOCAL_VALIDATION_FAILED' });
  });

  it("dead-letters a QUOTE-request trigger whose assembled pain.001 fails local schema validation (US-PPA-12) - today's real, already-documented gap", async () => {
    const envelope = baseEnvelope({ id: 'quote-trigger-1', body: { transactionId: 'anchor-trigger-1' } });
    await writeAhead(envelope);

    await expect(processEnvelope(envelope)).resolves.toBeUndefined();
    expect(await statusOf('quote-trigger-1')).toBe('failed');
    expect(await errorOf('quote-trigger-1')).toMatchObject({ code: 'LOCAL_VALIDATION_FAILED' });
  });

  it("dead-letters a QUOTE-callback trigger whose assembled pain.013 fails local schema validation (US-PPA-12) - today's real, already-documented gap", async () => {
    // The QUOTE callback can't resolve its own anchor - it needs the id-map the request leg writes.
    const request = baseEnvelope({ id: 'quote-cb-1', body: { transactionId: 'anchor-cb-1' } });
    await writeAhead(request);
    await processEnvelope(request).catch(() => {});

    const callback = baseEnvelope({
      id: 'quote-cb-1',
      msgType: 'callback' as EventEnvelope['msgType'],
      body: { payeeReceiveAmount: { currency: 'ZMW', amount: '1' }, payeeFspFee: { currency: 'ZMW', amount: '0' } },
    });
    await writeAhead(callback);

    await expect(processEnvelope(callback)).resolves.toBeUndefined();
    expect(await statusOf('quote-cb-1')).toBe('failed');
    expect(await errorOf('quote-cb-1')).toMatchObject({ code: 'LOCAL_VALIDATION_FAILED' });
  });

  it('reaches pacs.002 assembly for a cross-border TRANSFER callback trigger, passes validation, and dispatches to TMS (US-PPA-11/12/13)', async () => {
    const fxTransfer = baseEnvelope({
      id: 'fxtransfer-cb-1',
      eventType: 'FXTRANSFER' as EventEnvelope['eventType'],
      body: { determiningTransferId: 'transfer-cb-crossborder-1' },
    });
    await writeAhead(fxTransfer);
    await processEnvelope(fxTransfer);

    const callback = baseEnvelope({
      id: 'transfer-cb-crossborder-1',
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      msgType: 'callback' as EventEnvelope['msgType'],
      body: { transferState: 'COMMITTED', completedTimestamp: new Date().toISOString() },
    });
    await writeAhead(callback);

    // This pacs.002 happens to satisfy the pinned schema's required fields
    // even without a cached pacs.008 identifier mapping (OrgnlInstrId/
    // OrgnlEndToEndId come back empty strings, which still satisfy
    // "type": "string") - see validation.service.test.ts for the schema
    // fixture this mirrors. The mocked TMS client (tms-mock.ts) always
    // succeeds, so this exercises the full dispatch path, including the
    // pacs.002-is-terminal ValKey clear (FSD §6.4.4).
    await expect(processEnvelope(callback)).resolves.toBeUndefined();
    expect(await statusOf('transfer-cb-crossborder-1')).toBe('completed');
  });

  it('dead-letters a schema-valid pacs.008 that fails the R-35 field-completeness check (no ilpPacket - EndToEndId/Cdtr.Nm/CdtrAcct.Nm empty)', async () => {
    const anchor = 'anchor-completeness-1';

    const quoteRequest = baseEnvelope({
      id: anchor,
      body: {
        transactionId: anchor,
        quoteId: 'q1',
        amount: { currency: 'ZMW', amount: '1' },
        payer: {
          partyIdInfo: { partyIdentifier: '16665551002' },
          personalInfo: { complexName: { firstName: 'First', lastName: 'Last' }, dateOfBirth: '1984-01-01' },
          name: 'Display-Test',
        },
        payee: { partyIdInfo: { partyIdentifier: '16665551001' } },
        transactionType: { scenario: 'TRANSFER', initiatorType: 'CONSUMER' },
        note: 'test',
      },
    });
    await writeAhead(quoteRequest);
    await processEnvelope(quoteRequest).catch(() => {}); // pain.001 dead-letters (expected, unrelated to this test) - the merge into `quote` still happens.

    const quoteCallback = baseEnvelope({
      id: anchor,
      msgType: 'callback' as EventEnvelope['msgType'],
      body: {
        payeeFspFee: { currency: 'ZMW', amount: '0' },
        extensionList: {
          extension: [
            { key: 'CdtTrfTxInf.ChrgBr', value: 'CRED' },
            { key: 'GrpHdr.SttlmInf.SttlmMtd', value: 'CLRG' },
          ],
        },
      },
    });
    await writeAhead(quoteCallback);
    await processEnvelope(quoteCallback).catch(() => {}); // pain.013 dead-letters (expected, unrelated) - `quoteCallback` still merges.

    const fxQuoteCallback = baseEnvelope({
      id: 'fxquote-cb-1',
      eventType: 'FXQUOTE' as EventEnvelope['eventType'],
      msgType: 'callback' as EventEnvelope['msgType'],
      body: {
        conversionTerms: {
          determiningTransferId: anchor,
          sourceAmount: { currency: 'MWK', amount: '60' },
          targetAmount: { currency: 'ZMW', amount: '1' },
        },
      },
    });
    await writeAhead(fxQuoteCallback);
    await processEnvelope(fxQuoteCallback);
    expect(await statusOf('fxquote-cb-1')).toBe('completed');

    // No ilpPacket - EndToEndId/Cdtr.Nm/CdtrAcct.Nm all come back empty, but
    // every other required field is now cached, so this is schema-*valid*
    // (empty strings still satisfy "type": "string") and only the R-35
    // completeness check catches it.
    const transferPrepare = baseEnvelope({
      id: anchor,
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      body: {
        transferId: anchor,
        payerFsp: 'test-mwk-dfsp',
        payeeFsp: 'test-zmw-dfsp',
        amount: { currency: 'ZMW', amount: '1' },
        expiration: '2025-01-01T00:00:00Z',
      },
    });
    await writeAhead(transferPrepare);

    await expect(processEnvelope(transferPrepare)).resolves.toBeUndefined();
    expect(await statusOf(anchor)).toBe('failed');
    const error = await errorOf(anchor);
    expect(error).toMatchObject({ code: 'LOCAL_VALIDATION_FAILED' });
    expect(error?.description).toContain('field-completeness check failed');
    expect(error?.description).toContain('PmtId.EndToEndId');
    expect(error?.description).toContain('Cdtr.Nm');
    expect(error?.description).toContain('CdtrAcct.Nm');
  });
});
