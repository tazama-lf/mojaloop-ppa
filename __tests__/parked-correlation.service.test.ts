import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { loggerService } from '../src/logger.js';
import { mockPool } from './helpers/postgres-mock.js';
import type { TransactionState } from '../src/interfaces/correlation.js';
import { correlationParkedCounter, registry } from '../src/services/metrics.service.js';

const { deleteParkedCorrelation, getParkedCorrelation, parkCorrelationState, purgeExpiredParkedCorrelations } =
  await import('../src/services/parked-correlation.service.js');

const state = (key: string): TransactionState => ({
  key,
  correlationId: 'corr-1',
  pacs008SentIds: { instrId: 'i-1', endToEndId: 'e-1' },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
});

describe('parked-correlation.service (US-PPA-16)', () => {
  beforeEach(async () => {
    await mockPool.query('DELETE FROM parked_correlation');
    correlationParkedCounter.reset();
  });

  it('returns undefined for an anchor nothing was ever parked under', async () => {
    expect(await getParkedCorrelation('never-parked')).toBeUndefined();
  });

  it('parks a leg state, retrievable afterwards by anchor', async () => {
    await parkCorrelationState(state('anchor-1'));
    const parked = await getParkedCorrelation('anchor-1');
    expect(parked?.pacs008SentIds).toEqual({ instrId: 'i-1', endToEndId: 'e-1' });
    expect(parked?.key).toBe('anchor-1');
  });

  it('is idempotent by anchor - a second park overwrites rather than duplicating', async () => {
    await parkCorrelationState(state('anchor-2'));
    await parkCorrelationState({ ...state('anchor-2'), pacs008SentIds: { instrId: 'i-2', endToEndId: 'e-2' } });
    const { rows } = await mockPool.query('SELECT count(*)::int AS count FROM parked_correlation WHERE anchor = $1', ['anchor-2']);
    expect(rows[0].count).toBe(1);
    expect((await getParkedCorrelation('anchor-2'))?.pacs008SentIds).toEqual({ instrId: 'i-2', endToEndId: 'e-2' });
  });

  it('raises the informational alert counter on park - distinct from the DLQ-write counter (US-PPA-16 AC)', async () => {
    await parkCorrelationState(state('anchor-3'));
    const text = await registry.metrics();
    expect(text).toContain('ppa_correlation_parked_total 1');
  });

  it('logs the park as a warning-level callback timeout carrying the transferId and both pacs.008 ids', async () => {
    const warnSpy = jest.spyOn(loggerService, 'warn').mockImplementation(() => {});
    const logSpy = jest.spyOn(loggerService, 'log');
    try {
      await parkCorrelationState(state('anchor-5'));
      expect(warnSpy).toHaveBeenCalledWith(
        'Callback timeout: no transfer fulfil before correlation TTL - transferId anchor-5, EndToEndId e-1, InstrId i-1; parked for late arrival',
        'parkCorrelationState',
      );
      expect(logSpy).not.toHaveBeenCalled();
    } finally {
      warnSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it('deletes a parked entry, a no-op if nothing was ever parked', async () => {
    await parkCorrelationState(state('anchor-4'));
    await deleteParkedCorrelation('anchor-4');
    expect(await getParkedCorrelation('anchor-4')).toBeUndefined();
    await expect(deleteParkedCorrelation('never-parked')).resolves.toBeUndefined();
  });

  describe('purgeExpiredParkedCorrelations (US-PPA-16 AC: "effective correlation lifetime extends to the DLQ\'s 90-day retention")', () => {
    const ONE_DAY_MS = 86400000;

    it('purges a parked entry older than the retention window', async () => {
      await parkCorrelationState(state('anchor-old'));
      const old = new Date(Date.now() - 91 * ONE_DAY_MS).toISOString();
      await mockPool.query('UPDATE parked_correlation SET updated_at = $1 WHERE anchor = $2', [old, 'anchor-old']);

      const purged = await purgeExpiredParkedCorrelations(90);

      expect(purged).toBe(1);
      expect(await getParkedCorrelation('anchor-old')).toBeUndefined();
    });

    it('leaves a parked entry newer than the retention window untouched', async () => {
      await parkCorrelationState(state('anchor-new'));

      const purged = await purgeExpiredParkedCorrelations(90);

      expect(purged).toBe(0);
      expect(await getParkedCorrelation('anchor-new')).toBeDefined();
    });
  });
});
