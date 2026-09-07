import { beforeEach, describe, expect, it } from '@jest/globals';
import { domesticTransferDiscardedCounter, recordDomesticTransferDiscarded, registry } from '../src/services/metrics.service.js';

describe('metrics.service', () => {
  beforeEach(() => {
    domesticTransferDiscardedCounter.reset();
  });

  it('starts at zero', async () => {
    const text = await registry.metrics();
    expect(text).toContain('ppa_domestic_transfer_discarded_total 0');
  });

  it('increments on each call', async () => {
    recordDomesticTransferDiscarded();
    recordDomesticTransferDiscarded();
    const text = await registry.metrics();
    expect(text).toContain('ppa_domestic_transfer_discarded_total 2');
  });

  it('exposes standard Prometheus exposition format (HELP/TYPE lines)', async () => {
    const text = await registry.metrics();
    expect(text).toContain('# HELP ppa_domestic_transfer_discarded_total');
    expect(text).toContain('# TYPE ppa_domestic_transfer_discarded_total counter');
  });
});
