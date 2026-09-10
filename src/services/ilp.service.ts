import { deserializeIlpPrepare } from 'ilp-packet';
import { loggerService } from '../logger.js';

/**
 * Decodes a Mojoloop Transfer prepare's `ilpPacket` (US-PPA-10, FSD §7:
 * "base64url → ILP v4 packet → embedded base64url JSON"). Three layers, not
 * one: (1) base64url-decode the wire string to the binary ILP v4 Prepare
 * packet; (2) parse that binary (OER-encoded) structure - `ilp-packet`'s
 * `deserializeIlpPrepare` does this, giving back a `data` field that is
 * itself a Buffer; (3) that Buffer's own UTF-8 text is a **second**
 * base64url string, which decodes to the actual embedded JSON.
 *
 * The FSD's worked example (§7) truncates its sample `ilpPacket` string, so
 * this exact three-layer chain can't be verified byte-for-byte against a
 * real captured value - it's implemented per the FSD's own stated
 * description and verified round-trip-consistent against a
 * self-constructed packet in this file's tests, not against a real Kafka
 * capture. Flagged, not silently assumed correct.
 *
 * Returns `undefined` (never throws) on any decode failure - a malformed or
 * unexpected packet is a degraded-mapping case for the caller to handle
 * (FSD §6.4.3's degraded table), not a reason to crash the whole pipeline
 * stage.
 */
export function decodeIlpPacketData(ilpPacketBase64Url: string): Record<string, unknown> | undefined {
  try {
    const outer = Buffer.from(ilpPacketBase64Url, 'base64url');
    const { data } = deserializeIlpPrepare(outer);
    const inner = Buffer.from(data.toString('utf8'), 'base64url').toString('utf8');
    const parsed: unknown = JSON.parse(inner);
    return parsed !== null && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
  } catch (err) {
    loggerService.warn(`Failed to decode ilpPacket: ${err instanceof Error ? err.message : String(err)}`, 'decodeIlpPacketData');
    return undefined;
  }
}
