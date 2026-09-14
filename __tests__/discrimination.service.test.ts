import { beforeEach, describe, expect, it } from '@jest/globals';
import './helpers/ioredis-package-mock.js';
import { mockPool } from './helpers/postgres-mock.js';
import type { TransactionState } from '../src/interfaces/correlation.js';

const { initializeCacheClient, mergeState } = await import('../src/clients/cache.js');
const { writeAhead } = await import('../src/services/write-ahead.service.js');
const { domesticTransferDiscardedCounter } = await import('../src/services/metrics.service.js');
const { discriminateTransfer, isCrossBorder } = await import('../src/services/discrimination.service.js');

const baseState = (overrides: Partial<TransactionState>): TransactionState => ({
  key: 'anchor-1',
  correlationId: 'corr-1',
  createdAt: '',
  updatedAt: '',
  ...overrides,
});

describe('discrimination.service', () => {
  describe('isCrossBorder', () => {
    it('is cross-border when fxQuote is cached', () => {
      expect(isCrossBorder(baseState({ fxQuote: { foo: 'bar' } }))).toBe(true);
    });

    it('is cross-border when fxQuoteCallback is cached', () => {
      expect(isCrossBorder(baseState({ fxQuoteCallback: { foo: 'bar' } }))).toBe(true);
    });

    it('is cross-border when fxTransfer carries determiningTransferId (race case: FX quote absent, FX transfer present)', () => {
      expect(isCrossBorder(baseState({ fxTransfer: { determiningTransferId: 'anchor-1' } }))).toBe(true);
    });

    it('is domestic when nothing is cached', () => {
      expect(isCrossBorder(baseState({}))).toBe(false);
    });

    it('is domestic when fxTransfer is cached but carries no determiningTransferId', () => {
      expect(isCrossBorder(baseState({ fxTransfer: { commitRequestId: 'x' } }))).toBe(false);
    });
  });

  describe('discriminateTransfer', () => {
    beforeEach(async () => {
      await initializeCacheClient();
      await mockPool.query('DELETE FROM write_ahead');
      domesticTransferDiscardedCounter.reset();
    });

    it('proceeds cross-border and does not touch the write-ahead entry or the counter', async () => {
      const envelope = {
        msgType: 'request',
        eventType: 'TRANSFER',
        id: 'transfer-cb-1',
        correlationId: 'corr-1',
        'fspiop-source': 'payerfsp',
        body: {},
        timestamp: new Date().toISOString(),
      } as const;
      await writeAhead(envelope);
      await mergeState('transfer-cb-1', 'corr-1', 'fxQuote', { foo: 'bar' });

      const outcome = await discriminateTransfer('transfer-cb-1', 'request');
      expect(outcome).toBe('cross-border');

      const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['transfer-cb-1']);
      expect(rows[0].status).toBe('pending');
      const metrics = await domesticTransferDiscardedCounter.get();
      expect(metrics.values[0]?.value).toBe(0);
    });

    it('discards domestic: resolves the write-ahead entry and increments the counter', async () => {
      const envelope = {
        msgType: 'request',
        eventType: 'TRANSFER',
        id: 'transfer-domestic-1',
        correlationId: 'corr-1',
        'fspiop-source': 'payerfsp',
        body: {},
        timestamp: new Date().toISOString(),
      } as const;
      await writeAhead(envelope);

      const outcome = await discriminateTransfer('transfer-domestic-1', 'request');
      expect(outcome).toBe('domestic');

      const { rows } = await mockPool.query('SELECT status FROM write_ahead WHERE id = $1', ['transfer-domestic-1']);
      expect(rows[0].status).toBe('completed');
      const metrics = await domesticTransferDiscardedCounter.get();
      expect(metrics.values[0]?.value).toBe(1);
    });
  });
});
