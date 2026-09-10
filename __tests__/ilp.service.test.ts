import { describe, expect, it } from '@jest/globals';
import { serializeIlpPrepare } from 'ilp-packet';
import { decodeIlpPacketData } from '../src/services/ilp.service.js';

/** Builds a real ILP v4 Prepare packet, base64url-encoded twice per FSD §7's decode chain, the way MLA's own wire value would be shaped. */
function buildIlpPacket(embedded: Record<string, unknown>): string {
  const innerBase64Url = Buffer.from(JSON.stringify(embedded)).toString('base64url');
  const buf = serializeIlpPrepare({
    amount: '1000',
    executionCondition: Buffer.alloc(32),
    expiresAt: new Date(),
    destination: 'g.test',
    data: Buffer.from(innerBase64Url),
  });
  return Buffer.from(buf).toString('base64url');
}

describe('ilp.service', () => {
  it('decodes a real ILP v4 Prepare packet back to the embedded JSON (round trip)', () => {
    const embedded = { quoteId: 'q-1', transactionId: 'txn-1', payee: { partyIdInfo: { partyIdentifier: '16665551001' } } };
    const packet = buildIlpPacket(embedded);

    expect(decodeIlpPacketData(packet)).toEqual(embedded);
  });

  it('returns undefined (does not throw) on a garbage packet string', () => {
    expect(decodeIlpPacketData('not-a-real-packet')).toBeUndefined();
  });

  it('returns undefined when the embedded data is not a JSON object', () => {
    const buf = serializeIlpPrepare({
      amount: '1000',
      executionCondition: Buffer.alloc(32),
      expiresAt: new Date(),
      destination: 'g.test',
      data: Buffer.from(Buffer.from('"just a string"').toString('base64url')),
    });
    expect(decodeIlpPacketData(Buffer.from(buf).toString('base64url'))).toBeUndefined();
  });
});
