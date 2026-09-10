import { beforeEach, describe, expect, it } from '@jest/globals';
import './helpers/ioredis-package-mock.js';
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

  it('leaves a cross-border TRANSFER pending and throws - nothing exists yet to translate/send it (Epic 7)', async () => {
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

    await expect(processEnvelope(envelope)).rejects.toThrow('Epic 7 translation pipeline is not implemented yet');
    expect(await statusOf('transfer-crossborder-1')).toBe('pending');
  });

  it('leaves a non-TRANSFER trigger pending and throws - nothing exists yet to translate/send/claim it (Epic 7)', async () => {
    const envelope = baseEnvelope({ id: 'quote-trigger-1', body: { transactionId: 'anchor-trigger-1' } });
    await writeAhead(envelope);

    await expect(processEnvelope(envelope)).rejects.toThrow('Epic 7 translation pipeline is not implemented yet');
    expect(await statusOf('quote-trigger-1')).toBe('pending');
  });

  it('reaches pain.013 assembly for a QUOTE callback trigger and still throws at the same Epic 7 wall (US-PPA-09)', async () => {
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

    await expect(processEnvelope(callback)).rejects.toThrow('Epic 7 translation pipeline is not implemented yet');
    expect(await statusOf('quote-cb-1')).toBe('pending');
  });

  it('reaches pacs.002 assembly for a cross-border TRANSFER callback trigger and still throws at the same Epic 7 wall (US-PPA-11)', async () => {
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

    await expect(processEnvelope(callback)).rejects.toThrow('Epic 7 translation pipeline is not implemented yet');
    expect(await statusOf('transfer-cb-crossborder-1')).toBe('pending');
  });
});
