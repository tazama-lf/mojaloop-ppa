import { beforeEach, describe, expect, it } from '@jest/globals';
import './helpers/ioredis-package-mock.js';
import './helpers/tms-mock.js';
import { mockPool } from './helpers/postgres-mock.js';
import type { EventEnvelope } from '../src/interfaces/event-envelope.js';
import {
  fxQuoteCallbackExample,
  quoteCallbackExample,
  quoteRequestExample,
  transferFulfilExample,
  transferPrepareExample,
} from '../src/schemas/ingress-examples.js';

const { initializeCacheClient, mergeState } = await import('../src/clients/cache.js');
const { writeAhead, getWriteAheadEntry } = await import('../src/services/write-ahead.service.js');
const { processEnvelope } = await import('../src/services/pipeline.service.js');
const { parkCorrelationState, getParkedCorrelation } = await import('../src/services/parked-correlation.service.js');

const noopSleep = async (): Promise<void> => {};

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

// write_ahead is keyed by {id, msgType}, not id alone (found and fixed this session - see
// schemas/write-ahead.ts's doc comment) - both helpers need msgType to address a unique row.
const statusOf = async (id: string, msgType: string): Promise<string> => {
  const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1 AND msg_type = $2', [id, msgType]);
  return rows[0]?.status;
};

const errorOf = async (id: string, msgType: string): Promise<{ code: string; description: string } | undefined> => {
  const { rows } = await mockPool.query('SELECT error FROM write_ahead WHERE id = $1 AND msg_type = $2', [id, msgType]);
  return rows[0]?.error;
};

describe('pipeline.service', () => {
  beforeEach(async () => {
    await initializeCacheClient();
    await mockPool.query('DELETE FROM write_ahead');
    await mockPool.query('DELETE FROM parked_correlation');
  });

  it('marks the entry failed when the correlation anchor cannot be resolved', async () => {
    // QUOTE request with no transactionId in body - extractDirectAnchor has nothing to read.
    const envelope = baseEnvelope({ id: 'quote-unresolvable', body: {} });
    await writeAhead(envelope);

    await processEnvelope(envelope);

    expect(await statusOf('quote-unresolvable', 'request')).toBe('failed');
  });

  it('resolves the entry for an enrichment-only event (no trigger) once cached', async () => {
    const envelope = baseEnvelope({
      id: 'fxquote-1',
      eventType: 'FXQUOTE' as EventEnvelope['eventType'],
      body: { conversionTerms: { determiningTransferId: 'anchor-fxq-1' } },
    });
    await writeAhead(envelope);

    await processEnvelope(envelope);

    expect(await statusOf('fxquote-1', 'request')).toBe('completed');
  });

  it('resolves the entry for a domestic TRANSFER without reaching the translation stub', async () => {
    const envelope = baseEnvelope({
      id: 'transfer-domestic-1',
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      body: {},
    });
    await writeAhead(envelope);

    await processEnvelope(envelope);

    expect(await statusOf('transfer-domestic-1', 'request')).toBe('completed');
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
    expect(await statusOf('fxtransfer-crossborder-1', 'request')).toBe('completed');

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
    expect(await statusOf('transfer-crossborder-1', 'request')).toBe('failed');
    expect(await errorOf('transfer-crossborder-1', 'request')).toMatchObject({ code: 'LOCAL_VALIDATION_FAILED' });
  });

  it('resolves the entry for a domestic QUOTE-request trigger without reaching pain.001 mapping (FSD-owner-confirmed: EqvtAmt is not schema-buildable for a quote with no FX leg)', async () => {
    const envelope = baseEnvelope({ id: 'quote-trigger-1', body: { transactionId: 'anchor-trigger-1' } });
    await writeAhead(envelope);

    await expect(processEnvelope(envelope)).resolves.toBeUndefined();
    expect(await statusOf('quote-trigger-1', 'request')).toBe('completed');
  });

  it("resolves the entry for a domestic QUOTE-callback trigger the same way, once its anchor resolves via the request leg's id-map", async () => {
    // The QUOTE callback can't resolve its own anchor - it needs the id-map the request leg writes,
    // even though that request leg is itself discarded as domestic (discriminateQuote runs after correlateEvent).
    const request = baseEnvelope({ id: 'quote-cb-1', body: { transactionId: 'anchor-cb-1' } });
    await writeAhead(request);
    await processEnvelope(request);
    expect(await statusOf('quote-cb-1', 'request')).toBe('completed');

    const callback = baseEnvelope({
      id: 'quote-cb-1',
      msgType: 'callback' as EventEnvelope['msgType'],
      body: { payeeReceiveAmount: { currency: 'ZMW', amount: '1' }, payeeFspFee: { currency: 'ZMW', amount: '0' } },
    });
    await writeAhead(callback);

    await expect(processEnvelope(callback)).resolves.toBeUndefined();
    expect(await statusOf('quote-cb-1', 'callback')).toBe('completed');
  });

  it('reaches pacs.002 assembly for a cross-border TRANSFER callback trigger, passes validation, and dispatches to TMS (US-PPA-11/12/13)', async () => {
    const fxTransfer = baseEnvelope({
      id: 'fxtransfer-cb-1',
      eventType: 'FXTRANSFER' as EventEnvelope['eventType'],
      body: { determiningTransferId: 'transfer-cb-crossborder-1' },
    });
    await writeAhead(fxTransfer);
    await processEnvelope(fxTransfer);

    // pacs.008's real post-send identifier write-back (US-PPA-10/11/13) - seeded
    // directly here rather than replayed through a full prepare-leg send, since
    // that mapping is exactly what `resolveOriginalIds` needs to resolve for
    // real, and this test's own point is the callback side, not the prepare side.
    await mergeState('transfer-cb-crossborder-1', 'corr-1', 'pacs008SentIds', { instrId: 'instr-1', endToEndId: 'e2e-1' });

    const callback = baseEnvelope({
      id: 'transfer-cb-crossborder-1',
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      msgType: 'callback' as EventEnvelope['msgType'],
      body: { transferState: 'COMMITTED', completedTimestamp: new Date().toISOString() },
    });
    await writeAhead(callback);

    // The mocked TMS client (tms-mock.ts) always succeeds, so this exercises
    // the full dispatch path, including the pacs.002-is-terminal ValKey clear
    // (FSD §6.4.4).
    await expect(processEnvelope(callback)).resolves.toBeUndefined();
    expect(await statusOf('transfer-cb-crossborder-1', 'callback')).toBe('completed');
  });

  /** Seeds the cached FX-quote state `discriminateTransfer` (US-PPA-07) needs to classify `anchor` as cross-border - otherwise a bare TRANSFER callback never even reaches `handlePacs002`. */
  const seedCrossBorder = async (anchor: string): Promise<void> => {
    const fxTransfer = baseEnvelope({
      id: `${anchor}-fxtransfer`,
      eventType: 'FXTRANSFER' as EventEnvelope['eventType'],
      body: { determiningTransferId: anchor },
    });
    await writeAhead(fxTransfer);
    await processEnvelope(fxTransfer);
  };

  it('resolves a late-arriving pacs.002 trigger from the parked store after its ValKey correlation state has expired (US-PPA-16)', async () => {
    const anchor = 'transfer-cb-parked-1';
    await seedCrossBorder(anchor);
    // Simulates the leg's live ValKey state as it would have looked right before
    // TTL expiry - the parking mechanism itself (`correlation-park.service.ts`)
    // is covered separately; this test is about the late-arrival retrieval path.
    await parkCorrelationState({
      key: anchor,
      correlationId: 'corr-1',
      pacs008SentIds: { instrId: 'parked-instr-1', endToEndId: 'parked-e2e-1' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    });
    // No live cache entry for this anchor at all - the TTL has genuinely lapsed.

    const callback = baseEnvelope({
      id: anchor,
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      msgType: 'callback' as EventEnvelope['msgType'],
      body: { transferState: 'COMMITTED', completedTimestamp: new Date().toISOString() },
    });
    await writeAhead(callback);

    await expect(processEnvelope(callback)).resolves.toBeUndefined();
    expect(await statusOf(anchor, 'callback')).toBe('completed');
    // The completed leg's parked snapshot is cleaned up on success (dispatch.service.ts).
    expect(await getParkedCorrelation(anchor)).toBeUndefined();
  });

  it('dead-letters a pacs.002 trigger with no identity resolvable anywhere, without synthesizing a pacs.002 (US-PPA-16 AC, R-04)', async () => {
    const anchor = 'transfer-cb-unresolvable-1';
    await seedCrossBorder(anchor);
    const callback = baseEnvelope({
      id: anchor,
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      msgType: 'callback' as EventEnvelope['msgType'],
      body: { transferState: 'COMMITTED', completedTimestamp: new Date().toISOString() },
    });
    await writeAhead(callback);

    await expect(processEnvelope(callback, { sleepFn: noopSleep })).resolves.toBeUndefined();
    expect(await statusOf(anchor, 'callback')).toBe('failed');
    expect(await errorOf(anchor, 'callback')).toMatchObject({ code: 'IDENTITY_UNRESOLVED' });
  });

  it('dead-letters an error-callback pacs.002 trigger with no cached transaction anywhere (R-33), without synthesizing a pacs.002', async () => {
    const anchor = 'transfer-cb-error-unresolvable-1';
    await seedCrossBorder(anchor);
    const callback = baseEnvelope({
      id: anchor,
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      msgType: 'callback' as EventEnvelope['msgType'],
      body: {},
      error: { code: 'PAYEE_FSP_REJECTED_TXN', description: 'Rejected by payee FSP' },
    });
    await writeAhead(callback);

    await expect(processEnvelope(callback, { sleepFn: noopSleep })).resolves.toBeUndefined();
    expect(await statusOf(anchor, 'callback')).toBe('failed');
    expect(await errorOf(anchor, 'callback')).toMatchObject({ code: 'IDENTITY_UNRESOLVED' });
  });

  it('resolves within the bounded hold window once the prepare arrives mid-retry (US-PPA-17)', async () => {
    const anchor = 'transfer-cb-hold-resolves-1';
    await seedCrossBorder(anchor);
    const callback = baseEnvelope({
      id: anchor,
      eventType: 'TRANSFER' as EventEnvelope['eventType'],
      msgType: 'callback' as EventEnvelope['msgType'],
      body: { transferState: 'COMMITTED', completedTimestamp: new Date().toISOString() },
    });
    await writeAhead(callback);

    // Simulates the prepare's own pacs.008 send succeeding concurrently, during the hold window -
    // the injected sleep is where a real bounded wait would happen, so this is where it "arrives."
    const sleepFn = async (): Promise<void> => {
      await mergeState(anchor, 'corr-1', 'pacs008SentIds', { instrId: 'mid-hold-instr-1', endToEndId: 'mid-hold-e2e-1' });
    };

    await expect(processEnvelope(callback, { sleepFn })).resolves.toBeUndefined();
    expect(await statusOf(anchor, 'callback')).toBe('completed'); // resolved before the window was exhausted, never dead-lettered
  });

  it('automatically reconciles a dead-lettered fulfil once its late-arriving prepare succeeds (US-PPA-17)', async () => {
    const anchor = transferPrepareExample.id; // real FSD §7 corridor-capture fixtures - prepare and fulfil share this id

    // Cache the real quote/quoteCallback/fxQuoteCallback data the pacs.008 mapping/completeness check
    // needs, exactly as the live pipeline would. Processed here in id order, not real corridor order
    // (fxQuoteCallback normally precedes the quote request) - so both quote legs get discriminateQuote-
    // discarded as domestic (no FX-quote state cached yet at that point), not dead-lettered; either way
    // correlateEvent's own cache merge (which runs regardless of the discrimination outcome) still leaves
    // the payer/payee identity this test's pacs.008 assertions depend on. Unrelated to this test either
    // way. The fxQuoteCallback also establishes cross-border classification (US-PPA-07) for free, same
    // as a real cross-border corridor leg would.
    await writeAhead(quoteRequestExample);
    await processEnvelope(quoteRequestExample).catch(() => {});
    await writeAhead(quoteCallbackExample);
    await processEnvelope(quoteCallbackExample).catch(() => {});
    await writeAhead(fxQuoteCallbackExample);
    await processEnvelope(fxQuoteCallbackExample);

    // The fulfil arrives first (out of order) - dead-lettered under its own {id, 'callback'} row
    // once its bounded hold window is exhausted (no prepare processed yet) - write_ahead's composite
    // key (found and fixed this session) means the prepare's own row can never touch this one.
    await writeAhead(transferFulfilExample);
    await processEnvelope(transferFulfilExample, { sleepFn: noopSleep });
    expect(await statusOf(anchor, 'callback')).toBe('failed');
    expect((await getWriteAheadEntry(anchor, 'callback'))?.envelope.id).toBe(anchor);

    // The prepare finally arrives - validates and dispatches cleanly (real, already-verified fixture
    // data), which should automatically replay the dead-lettered fulfil once its own send succeeds.
    await writeAhead(transferPrepareExample);
    await processEnvelope(transferPrepareExample, { sleepFn: noopSleep });

    // Both legs now independently reflect their own successful outcome - the prepare's own pacs.008
    // send, and the fulfil's own reconciled pacs.002 send.
    expect(await statusOf(anchor, 'request')).toBe('completed');
    expect(await statusOf(anchor, 'callback')).toBe('completed');
  });

  it('dispatches a real cross-border QUOTE - both pain.001 and pain.013 - to TMS end to end, real FSD §7 fixtures', async () => {
    // Real corridor order: the FX quote (msgs 06/07) precedes the quote request (msg 10) - cache it first,
    // same as production traffic, so pain.001's own EqvtAmt is buildable without racing discriminateQuote's
    // own no-retry cache check (see its doc comment - a genuine, not-yet-solved race if the order were reversed).
    await writeAhead(fxQuoteCallbackExample);
    await processEnvelope(fxQuoteCallbackExample);

    await writeAhead(quoteRequestExample);
    await processEnvelope(quoteRequestExample);
    expect(await statusOf(quoteRequestExample.id, 'request')).toBe('completed');

    await writeAhead(quoteCallbackExample);
    await processEnvelope(quoteCallbackExample);
    expect(await statusOf(quoteCallbackExample.id, 'callback')).toBe('completed');
  });

  it('dead-letters a schema-valid pacs.008 that fails the R-35 field-completeness check (no ilpPacket - EndToEndId empty; payee still filled from the cached quote)', async () => {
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
    expect(await statusOf('fxquote-cb-1', 'callback')).toBe('completed');

    // No ilpPacket - EndToEndId/Cdtr.Nm/CdtrAcct.Nm all come back empty, but
    // every other required field is now cached, so this is schema-*valid*
    // (empty strings still satisfy "type": "string") and only the R-35
    // completeness check catches it. Note: this TRANSFER prepare deliberately
    // reuses the same `id`/`msgType` ('request', the default) as the QUOTE
    // request above, purely as this test's own shortcut to link correlation
    // state under one anchor - it durably overwrites that row's envelope
    // (write_ahead's composite key still only disambiguates by msgType, not
    // eventType), which is fine here since nothing re-reads the QUOTE
    // request's own row after this point.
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
    expect(await statusOf(anchor, 'request')).toBe('failed');
    const error = await errorOf(anchor, 'request');
    expect(error).toMatchObject({ code: 'LOCAL_VALIDATION_FAILED' });
    expect(error?.description).toContain('field-completeness check failed');
    expect(error?.description).toContain('PmtId.EndToEndId');
    expect(error?.description).not.toContain('Cdtr.Nm');
    expect(error?.description).not.toContain('CdtrAcct.Nm');
  });
});
