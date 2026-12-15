import type { Pacs008Message } from '../interfaces/translation.js';
import { loggerService } from '../logger.js';

/**
 * Shared, message-agnostic readers and party/account builders used by both
 * the quote-stage (`quote-translation.service.ts`, pain.001/pain.013) and
 * the transfer-stage (`translation.service.ts`, pacs.008/pacs.002)
 * builders. Split out of `translation.service.ts` once the complete
 * pain.001/pain.013 mapping pushed it past the project's file-length cap -
 * a natural seam, not an arbitrary one: nothing here knows about any one
 * message type.
 */

export interface Pin {
  msgId: string;
  creDtTm: string;
}

/** Reads a dot-path out of an unknown-shaped object, returning it only if it's the expected primitive type. */
export function readPath<T>(source: unknown, path: readonly string[], isType: (v: unknown) => v is T): T | undefined {
  let current: unknown = source;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return isType(current) ? current : undefined;
}

export const isString = (v: unknown): v is string => typeof v === 'string' && v !== '';
export const readString = (source: unknown, path: readonly string[]): string | undefined => readPath(source, path, isString);

const NO_PARTS = 0;
export const ZERO_AMOUNT = 0;

/** Mojaloop's `{ currency, amount }` money shape - parsed to a number for Tazama's `{ Amt, Ccy }`. */
export function readMoney(source: unknown, path: readonly string[]): { Amt: number; Ccy: string } | undefined {
  const currency = readString(source, [...path, 'currency']);
  const amountRaw = readString(source, [...path, 'amount']);
  if (currency === undefined || amountRaw === undefined) return undefined;
  const amount = Number(amountRaw);
  return Number.isFinite(amount) ? { Amt: amount, Ccy: currency } : undefined;
}

/**
 * Joins the quote request's `personalInfo.complexName` into one display
 * name (FSD §7: "Firstname-Test Middlename-Test Lastname-Test") - the only
 * legal-name representation Tazama's `Nm` field takes.
 */
export function readComplexName(source: unknown, basePath: readonly string[]): string | undefined {
  const first = readString(source, [...basePath, 'firstName']);
  const middle = readString(source, [...basePath, 'middleName']);
  const last = readString(source, [...basePath, 'lastName']);
  const parts = [first, middle, last].filter(isString);
  return parts.length > NO_PARTS ? parts.join(' ') : undefined;
}

/**
 * `Cdtr.Nm` degrades to the payee's MSISDN when no payee display name is
 * available - FSD Open Item #4's confirmed interim behaviour, not a gap.
 * No quote-request field carries a payee display name at all (confirmed -
 * see FSD §7's flag on `PUT /parties` not being a real Kafka event for this
 * pipeline), so this is the only path, not a fallback among several.
 */
export function resolveCreditorName(body: unknown): string | undefined {
  return readString(body, ['payee', 'partyIdInfo', 'partyIdentifier']);
}

/**
 * `Dbtr.Nm`/`DbtrAcct.Nm`'s final fallback - the payer's own MSISDN, once
 * both `personalInfo.complexName` (D10, `03_pacs008_mapping.md`) and
 * `payer.name` are exhausted. Mirrors `resolveCreditorName`'s already-
 * confirmed payee-side degrade (FSD Open Item #4), extended to the payer:
 * found in review via a real DRPP capture
 * (samples/mla-to-ppa-event-envelopes.md's Transaction 5, documented there
 * as "a real, naturally-occurring variant, not an injected fault") where
 * the payer carries only `partyIdInfo`, no `personalInfo` and no `name` at
 * all - both documented sources genuinely absent, not just undecomposable.
 */
export function resolveDebtorName(body: unknown): string | undefined {
  return readString(body, ['payer', 'partyIdInfo', 'partyIdentifier']);
}

export interface Money {
  Amt: number;
  Ccy: string;
}

/** The agreed FX-quote-callback pair, or `undefined` when not cached / unusable (a zero target would divide by zero) - shared by pacs.008's and the quote-stage messages' amount derivation. */
export function readFxPair(fx: Record<string, unknown> | undefined): { source: Money; target: Money } | undefined {
  const source = readMoney(fx, ['conversionTerms', 'sourceAmount']);
  const target = readMoney(fx, ['conversionTerms', 'targetAmount']);
  return source === undefined || target === undefined || target.Amt === ZERO_AMOUNT ? undefined : { source, target };
}

/**
 * Reads one scalar value out of a Mojaloop event's `extensionList.extension`
 * array by its ISO-mapping key (e.g. `CdtTrfTxInf.ChrgBr`,
 * `GrpHdr.SttlmInf.SttlmMtd`) - the side-channel the switch attaches its
 * own ISO field mapping under. FSD §7 warns these keys "cannot be copied
 * through unmodified" - but that warning is about *structural* id paths
 * (e.g. `FinInstnId.Othr.Id` vs. Tazama's `FinInstnId.ClrSysMmbId.MmbId`),
 * not a plain scalar value like these two, so reading them directly is
 * safe. Returns `undefined` (not a guessed default) when the key is
 * genuinely absent.
 */
export function readExtensionValue(body: unknown, key: string): string | undefined {
  const extensions = readPath(body, ['extensionList', 'extension'], (v): v is unknown[] => Array.isArray(v));
  const entry = extensions?.find((candidate) => readString(candidate, ['key']) === key);
  return entry === undefined ? undefined : readString(entry, ['value']);
}

export const resolveChrgBr = (body: unknown): string | undefined => readExtensionValue(body, 'CdtTrfTxInf.ChrgBr');
export const resolveSttlmMtd = (body: unknown): string | undefined => readExtensionValue(body, 'GrpHdr.SttlmInf.SttlmMtd');

const PAYEE_BIRTH_SENTINEL = '1900-01-01';
const UNKNOWN_CITY = 'Unknown';
const UNKNOWN_COUNTRY = 'ZZ';

/**
 * `CityOfBirth`/`CtryOfBirth` have no source anywhere in Mojaloop for
 * either party (FSD §7's own sample uses the same sentinel for both payer
 * and payee) - only `BirthDt` differs by party. `birthDt` defaulting to the
 * payee sentinel when not supplied covers the payer's own degraded case
 * (no cached quote request) without a second sentinel constant.
 */
export function buildPacs008Party(
  name: string,
  birthDt: string | undefined,
  msisdn: string,
): Pacs008Message['FIToFICstmrCdtTrf']['CdtTrfTxInf']['Dbtr'] {
  return {
    Nm: name,
    Id: {
      PrvtId: {
        DtAndPlcOfBirth: { BirthDt: birthDt ?? PAYEE_BIRTH_SENTINEL, CityOfBirth: UNKNOWN_CITY, CtryOfBirth: UNKNOWN_COUNTRY },
        Othr: [{ Id: msisdn, SchmeNm: { Prtry: 'MSISDN' } }],
      },
    },
    CtctDtls: { MobNb: msisdn },
  };
}

export function buildAccount(msisdn: string, displayName: string): Pacs008Message['FIToFICstmrCdtTrf']['CdtTrfTxInf']['DbtrAcct'] {
  return { Id: { Othr: [{ Id: msisdn, SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: displayName };
}

/**
 * `{scenario, initiatorType} → Purp.Cd`. CCH-local 4-char codes (not ISO
 * 20022 ExternalPurposeCode1Code) following the shape the deployment
 * already uses for TRANSFER (MP2P/MP2B). All five documented Mojaloop
 * scenarios get a mapping. DEPOSIT maps to MDEP, which rule-078 has no
 * case for, so it falls through to the alternative case (.err) as TC013
 * expects. Leaving DEPOSIT unmapped would not reach rule-078 at all: the
 * TMS pacs.008 schema requires Purp, so the pacs.008 is dead-lettered and
 * the transaction is never evaluated.
 *
 * Code naming: M-prefix echoes MP2P/MP2B (M for Mobile). The 4 suffix
 * chars are a mnemonic for the scenario.
 *
 * Downstream rule-078's config maps each Cd to a severity band; keep the
 * two in sync when either changes.
 *
 * Earlier state: only TRANSFER/CONSUMER and TRANSFER/BUSINESS were
 * mapped, with a comment that WITHDRAWAL/PAYMENT/REFUND/DEPOSIT were
 * "TBD - do not guess". Adding mappings for the first three (DEPOSIT
 * deliberately not) unblocks TC008/09/11/12 which need those scenarios
 * to survive PPA's Purp-required schema check.
 */
const CONFIRMED_PURPOSE_CODES: Readonly<Record<string, string>> = {
  'TRANSFER|CONSUMER': 'MP2P',
  'TRANSFER|BUSINESS': 'MP2B',
  'WITHDRAWAL|CONSUMER': 'MWTH',
  'WITHDRAWAL|BUSINESS': 'MWTH',
  'PAYMENT|CONSUMER': 'MPAY',
  'PAYMENT|BUSINESS': 'MPAY',
  'REFUND|CONSUMER': 'MREF',
  'REFUND|BUSINESS': 'MREF',
  'DEPOSIT|CONSUMER': 'MDEP',
  'DEPOSIT|BUSINESS': 'MDEP',
};

export function resolvePurposeCode(
  scenario: string | undefined,
  initiatorType: string | undefined,
  envelopeId: string,
): string | undefined {
  if (scenario === undefined || initiatorType === undefined) return undefined;
  const code = CONFIRMED_PURPOSE_CODES[`${scenario}|${initiatorType}`];
  if (code === undefined) {
    loggerService.warn(
      `pacs.008 for ${envelopeId}: no confirmed Purp.Cd mapping for transactionType {scenario: ${scenario}, initiatorType: ${initiatorType}} - Purp omitted rather than guessed`,
      'resolvePurposeCode',
    );
  }
  return code;
}
