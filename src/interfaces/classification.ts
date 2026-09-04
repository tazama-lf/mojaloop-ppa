/**
 * The four - and only four - Tazama message types PPA's translation stage
 * produces (FSD §6.4.1, §6.5/Annex A.3). Not exhaustive of US-PPA-05's full
 * classification table (correlation/caching, enrichment-only events) - just
 * the trigger -> isoMessageType slice US-PPA-04's idempotency check depends
 * on. Extend this file, don't duplicate it, when US-PPA-05 lands in full.
 */
export enum IsoMessageType {
  Pain001 = 'pain.001.001.11',
  Pain013 = 'pain.013.001.09',
  Pacs008 = 'pacs.008.001.10',
  Pacs002 = 'pacs.002.001.12',
}

/** `null` means the event does not trigger a Tazama message (FXQUOTE/FXTRANSFER - enrichment/correlation only, FSD §6.4.1). */
export type TriggerClassification = { isoMessageType: IsoMessageType } | null;
