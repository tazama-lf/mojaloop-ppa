import { describe, expect, it, jest } from '@jest/globals';

describe('health.service', () => {
  describe('checkLiveness', () => {
    it('returns true when the process is responsive', async () => {
      jest.unstable_mockModule('../src/services/write-ahead.service.js', () => ({
        isWriteAheadStoreReachable: async () => true,
      }));
      const { checkLiveness } = await import('../src/services/health.service.js');
      expect(checkLiveness()).toBe(true);
    });
  });

  describe('checkReadiness', () => {
    it('reports ready when the write-ahead store is reachable', async () => {
      jest.resetModules();
      jest.unstable_mockModule('../src/services/write-ahead.service.js', () => ({
        isWriteAheadStoreReachable: async () => true,
      }));
      const { checkReadiness } = await import('../src/services/health.service.js');
      const result = await checkReadiness();
      expect(result.ready).toBe(true);
      expect(result.checks.writeAheadStore).toBe(true);
    });

    it('reports not ready when the write-ahead store is unreachable', async () => {
      jest.resetModules();
      jest.unstable_mockModule('../src/services/write-ahead.service.js', () => ({
        isWriteAheadStoreReachable: async () => false,
      }));
      const { checkReadiness } = await import('../src/services/health.service.js');
      const result = await checkReadiness();
      expect(result.ready).toBe(false);
      expect(result.checks.writeAheadStore).toBe(false);
    });

    it('does not report on ValKey or the TMS token chain', async () => {
      jest.resetModules();
      jest.unstable_mockModule('../src/services/write-ahead.service.js', () => ({
        isWriteAheadStoreReachable: async () => true,
      }));
      const { checkReadiness } = await import('../src/services/health.service.js');
      const result = await checkReadiness();
      expect(result.checks).not.toHaveProperty('valkey');
      expect(result.checks).not.toHaveProperty('tms');
    });
  });
});
