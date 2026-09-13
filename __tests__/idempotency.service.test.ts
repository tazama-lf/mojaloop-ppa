import { beforeEach, describe, expect, it } from '@jest/globals';
import { mockPool } from './helpers/postgres-mock.js';
import { IsoMessageType } from '../src/interfaces/classification.js';

const { claimTriggerOnce, releaseTriggerClaim } = await import('../src/services/idempotency.service.js');

describe('idempotency.service', () => {
  beforeEach(async () => {
    await mockPool.query('DELETE FROM processed_pairs');
  });

  it('claims the first event of a given pair', async () => {
    expect(await claimTriggerOnce('transfer-1', IsoMessageType.Pacs002)).toBe(true);
  });

  it('drops a repeat of an already-claimed pair', async () => {
    await claimTriggerOnce('transfer-1', IsoMessageType.Pacs002);
    expect(await claimTriggerOnce('transfer-1', IsoMessageType.Pacs002)).toBe(false);
  });

  it('drops a transfer terminal-state repeat regardless of a different TxSts - same pair, still a duplicate', async () => {
    // TxSts lives in the envelope body, not the key - the key is blind to it by design (AC).
    await claimTriggerOnce('transfer-1', IsoMessageType.Pacs002); // e.g. first COMMITTED
    expect(await claimTriggerOnce('transfer-1', IsoMessageType.Pacs002)).toBe(false); // e.g. later ABORTED - still dropped
  });

  it('treats different isoMessageTypes for the same id as distinct pairs', async () => {
    expect(await claimTriggerOnce('leg-1', IsoMessageType.Pain001)).toBe(true);
    expect(await claimTriggerOnce('leg-1', IsoMessageType.Pain013)).toBe(true);
  });

  it('treats the same isoMessageType for different ids as distinct pairs', async () => {
    expect(await claimTriggerOnce('transfer-1', IsoMessageType.Pacs008)).toBe(true);
    expect(await claimTriggerOnce('transfer-2', IsoMessageType.Pacs008)).toBe(true);
  });

  it('resolves a concurrent-replica race on the same pair to exactly one winner', async () => {
    const results = await Promise.all([
      claimTriggerOnce('race-1', IsoMessageType.Pacs002),
      claimTriggerOnce('race-1', IsoMessageType.Pacs002),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  describe('releaseTriggerClaim (US-PPA-13)', () => {
    it('allows a fresh claim after releasing a prior one - a corrected/retried resend is not blocked as a false duplicate', async () => {
      await claimTriggerOnce('transfer-1', IsoMessageType.Pacs002);
      await releaseTriggerClaim('transfer-1', IsoMessageType.Pacs002);
      expect(await claimTriggerOnce('transfer-1', IsoMessageType.Pacs002)).toBe(true);
    });

    it('releasing a pair that was never claimed is a harmless no-op', async () => {
      await expect(releaseTriggerClaim('never-claimed', IsoMessageType.Pain001)).resolves.toBeUndefined();
    });

    it('only releases the exact {id, isoMessageType} pair, leaving other pairs for the same id untouched', async () => {
      await claimTriggerOnce('leg-1', IsoMessageType.Pain001);
      await claimTriggerOnce('leg-1', IsoMessageType.Pain013);
      await releaseTriggerClaim('leg-1', IsoMessageType.Pain001);
      expect(await claimTriggerOnce('leg-1', IsoMessageType.Pain001)).toBe(true); // released, re-claimable
      expect(await claimTriggerOnce('leg-1', IsoMessageType.Pain013)).toBe(false); // untouched, still claimed
    });
  });
});
