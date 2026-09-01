import { checkLiveness, checkReadiness } from '../src/services/health.service.js';

describe('health.service', () => {
  describe('checkLiveness', () => {
    it('returns true when the process is responsive', () => {
      expect(checkLiveness()).toBe(true);
    });
  });

  describe('checkReadiness', () => {
    it('reports ready when the write-ahead store is reachable', () => {
      const result = checkReadiness();
      expect(result.ready).toBe(true);
      expect(result.checks.writeAheadStore).toBe(true);
    });

    it('does not report on ValKey or the TMS token chain', () => {
      const result = checkReadiness();
      expect(result.checks).not.toHaveProperty('valkey');
      expect(result.checks).not.toHaveProperty('tms');
    });
  });
});
