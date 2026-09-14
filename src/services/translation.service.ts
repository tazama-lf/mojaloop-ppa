import { ulid } from 'ulid';
import { mergeState } from '../clients/cache.js';
import type { EventEnvelope } from '../interfaces/event-envelope.js';
import type { MergeableField, TransactionState } from '../interfaces/correlation.js';
import type { Pacs002Message, Pacs008Message, Pain001Message, Pain013Message, TxSts } from '../interfaces/translation.js';
import { decodeIlpPacketData } from './ilp.service.js';
import { loggerService } from '../logger.js';

interface Pin {
  msgId: string;
  creDtTm: string;
}

/** Reads a dot-path out of an unknown-shaped object, returning it only if it's the expected primitive type. */
function readPath<T>(source: unknown, path: readonly string[], isType: (v: unknown) => v is T): T | undefined {
  let current: unknown = source;
  for (const segment of path) {
    if (current === null || typeof current !== 'object') return undefined;
    current = (current as Record<string, unknown>)[segment];
  }
  return isType(current) ? current : undefined;
}

const isString = (v: unknown): v is string => typeof v === 'string' && v !== '';
const readString = (source: unknown, path: readonly string[]): string | undefined => readPath(source, path, isString);

const NO_PARTS = 0;
const ZERO_AMOUNT = 0;

/** Mojaloop's `{ currency, amount }` money shape - parsed to a number for Tazama's `{ Amt, Ccy }`. */
function readMoney(source: unknown, path: readonly string[]): { Amt: number; Ccy: string } | undefined {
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
function readComplexName(source: unknown, basePath: readonly string[]): string | undefined {
  const first = readString(source, [...basePath, 'firstName']);
  const middle = readString(source, [...basePath, 'middleName']);
  const last = readString(source, [...basePath, 'lastName']);
  const parts = [first, middle, last].filter(isString);
  return parts.length > NO_PARTS ? parts.join(' ') : undefined;
}

function buildParty(body: unknown): { Nm: string; Id?: { PrvtId: { DtAndPlcOfBirth: { BirthDt: string } } } } | undefined {
  const name = readComplexName(body, ['payer', 'personalInfo', 'complexName']);
  if (name === undefined) return undefined;
  const birthDt = readString(body, ['payer', 'personalInfo', 'dateOfBirth']);
  return { Nm: name, ...(birthDt === undefined ? {} : { Id: { PrvtId: { DtAndPlcOfBirth: { BirthDt: birthDt } } } }) };
}

/**
 * `Cdtr.Nm` degrades to the payee's MSISDN when no payee display name is
 * available - FSD Open Item #4's confirmed interim behaviour, not a gap.
 * No quote-request field carries a payee display name at all (confirmed -
 * see FSD §7's flag on `PUT /parties` not being a real Kafka event for this
 * pipeline), so this is the only path, not a fallback among several.
 */
function resolveCreditorName(body: unknown): string | undefined {
  return readString(body, ['payee', 'partyIdInfo', 'partyIdentifier']);
}

/**
 * `Amt.EqvtAmt` (payer-currency equivalent of the payee-currency `InstdAmt`)
 * is only knowable once the FX quote is agreed - the request leg's
 * `targetAmount` carries no `amount`, only a currency (FSD §7). Reads from
 * the cached FXQUOTE **callback** for that reason, not the request.
 *
 * Field-direction flag: `CcyOfTrf`/`XchgRateInf.UnitCcy` are populated per a
 * best-effort reading of the ISO 20022 element (no full worked pain.001
 * JSON sample exists in the FSD to verify direction against, unlike
 * pacs.008's §7 sample) - `CcyOfTrf` is set to the payee/settlement
 * currency and `UnitCcy` to the same, mirroring pacs.008's own source/target
 * derivation (§6.5's mapping row). Worth confirming once real schema
 * validation (US-PPA-12) or a Tazama-side worked example is available.
 */
function buildEqvtAmt(
  fxQuoteCallback: Record<string, unknown> | undefined,
): Pain001Message['CstmrCdtTrfInitn']['PmtInf']['CdtTrfTxInf']['Amt']['EqvtAmt'] {
  if (fxQuoteCallback === undefined) return undefined;
  const source = readMoney(fxQuoteCallback, ['conversionTerms', 'sourceAmount']);
  const target = readMoney(fxQuoteCallback, ['conversionTerms', 'targetAmount']);
  if (source === undefined || target === undefined || target.Amt === ZERO_AMOUNT) return undefined;
  return {
    Amt: source,
    CcyOfTrf: target.Ccy,
    XchgRateInf: { UnitCcy: target.Ccy, XchgRate: source.Amt / target.Amt },
  };
}

/**
 * Resolves a translated message's pinned `GrpHdr.MsgId`/`CreDtTm`,
 * generating and persisting them only on first assembly (FSD §6.5.4) - a
 * retry (the startup sweep re-running this same envelope) must reuse the
 * exact same values, never regenerate. One pin field per message type
 * (`pain001Pin`, `pain013Pin`, ...) - see `interfaces/correlation.ts`'s doc
 * comment for why this isn't a shared map.
 */
async function resolvePin(field: MergeableField, existing: Pin | undefined, anchor: string, correlationId: string): Promise<Pin> {
  if (existing !== undefined) return existing;
  const pin: Pin = { msgId: ulid(), creDtTm: new Date().toISOString() };
  // `mergeState` takes a plain `Record<string, unknown>` payload; spreading rather than
  // passing `pin` directly avoids widening `Pin` itself to carry an index signature.
  await mergeState(anchor, correlationId, field, { ...pin });
  return pin;
}

export async function resolvePain001Pin(anchor: string, correlationId: string, state: TransactionState): Promise<Pin> {
  return await resolvePin('pain001Pin', state.pain001Pin, anchor, correlationId);
}

export async function resolvePain013Pin(anchor: string, correlationId: string, state: TransactionState): Promise<Pin> {
  return await resolvePin('pain013Pin', state.pain013Pin, anchor, correlationId);
}

export async function resolvePacs008Pin(anchor: string, correlationId: string, state: TransactionState): Promise<Pin> {
  return await resolvePin('pacs008Pin', state.pacs008Pin, anchor, correlationId);
}

export async function resolvePacs002Pin(anchor: string, correlationId: string, state: TransactionState): Promise<Pin> {
  return await resolvePin('pacs002Pin', state.pacs002Pin, anchor, correlationId);
}

/**
 * Pure field mapping (FSD §6.4.3/§6.5) - no I/O. `envelope` is the QUOTE
 * request; `state` is the correlation entry as of this same processing
 * step (already includes this envelope's own merged body under `quote`,
 * and any cached FX-quote enrichment under `fxQuote`/`fxQuoteCallback`).
 *
 * Scoped to the fields this story's AC names, not full schema completeness
 * - see `interfaces/translation.ts`'s doc comment for what's intentionally
 * left out, deferred to US-PPA-12's validation pass rather than guessed.
 */
export function buildPain001(envelope: Pick<EventEnvelope, 'id' | 'body'>, state: TransactionState, pin: Pin): Pain001Message {
  const { body } = envelope;
  const quoteId = readString(body, ['quoteId']) ?? '';
  const instdAmt = readMoney(body, ['amount']) ?? { Amt: ZERO_AMOUNT, Ccy: '' };
  const party = buildParty(body) ?? { Nm: '' };
  const creditorName = resolveCreditorName(body);

  if (creditorName === undefined) {
    loggerService.warn(
      `pain.001 for ${envelope.id}: no payee display source found (neither a name nor an MSISDN) - Cdtr.Nm will be empty`,
      'buildPain001',
    );
  }

  const determiningTransferId = readString(body, ['determiningTransferId']);
  const eqvtAmt = buildEqvtAmt(state.fxQuoteCallback);
  if (eqvtAmt === undefined && determiningTransferId !== undefined) {
    // FX linkage present but no agreed FX-quote callback cached yet - degraded, not the expected no-FX-leg case (FSD §6.4.6's "An FX quote never arrives" row).
    loggerService.warn(
      `pain.001 for ${envelope.id}: determiningTransferId present but no cached FX-quote callback - emitting degraded (no EqvtAmt)`,
      'buildPain001',
    );
  }

  return {
    TxTp: 'pain.001.001.11',
    CstmrCdtTrfInitn: {
      GrpHdr: { MsgId: pin.msgId, CreDtTm: pin.creDtTm, InitgPty: party },
      PmtInf: {
        PmtInfId: quoteId,
        Dbtr: party,
        CdtTrfTxInf: {
          PmtId: { EndToEndId: readString(body, ['transactionId']) ?? '' },
          Amt: { InstdAmt: { Amt: instdAmt }, ...(eqvtAmt === undefined ? {} : { EqvtAmt: eqvtAmt }) },
          Cdtr: { Nm: creditorName ?? '' },
        },
      },
    },
  };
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
function readExtensionValue(body: unknown, key: string): string | undefined {
  const extensions = readPath(body, ['extensionList', 'extension'], (v): v is unknown[] => Array.isArray(v));
  const entry = extensions?.find((candidate) => readString(candidate, ['key']) === key);
  return entry === undefined ? undefined : readString(entry, ['value']);
}

const resolveChrgBr = (body: unknown): string | undefined => readExtensionValue(body, 'CdtTrfTxInf.ChrgBr');
const resolveSttlmMtd = (body: unknown): string | undefined => readExtensionValue(body, 'GrpHdr.SttlmInf.SttlmMtd');

/**
 * Pure field mapping (FSD §6.4.3/§6.5) - no I/O. `envelope` is the QUOTE
 * callback. Scoped to the fields this story's AC names, same caveat as
 * `buildPain001` re: schema completeness.
 */
export function buildPain013(envelope: Pick<EventEnvelope, 'id' | 'body'>, pin: Pin): Pain013Message {
  const { body } = envelope;
  const chrgBr = resolveChrgBr(body);
  if (chrgBr === undefined) {
    loggerService.warn(
      `pain.013 for ${envelope.id}: no ChrgBr extension key found on the callback - ChrgBr will be absent, not defaulted`,
      'buildPain013',
    );
  }

  const payeeReceiveAmount = readMoney(body, ['payeeReceiveAmount']) ?? { Amt: ZERO_AMOUNT, Ccy: '' };
  const payeeFspFee = readMoney(body, ['payeeFspFee']) ?? { Amt: ZERO_AMOUNT, Ccy: '' };
  const payeeFspCommission = readMoney(body, ['payeeFspCommission']);

  return {
    TxTp: 'pain.013.001.09',
    CdtrPmtActvtnReq: {
      GrpHdr: { MsgId: pin.msgId, CreDtTm: pin.creDtTm },
      PmtInf: {
        XpryDt: { DtTm: readString(body, ['expiration']) ?? '' },
        CdtTrfTxInf: {
          ...(chrgBr === undefined ? {} : { ChrgBr: chrgBr }),
          SplmtryData: {
            Envlp: {
              Doc: {
                PyeeRcvAmt: { Amt: payeeReceiveAmount },
                PyeeFinSvcsPrvdrFee: { Amt: payeeFspFee },
                ...(payeeFspCommission === undefined ? {} : { PyeeFinSvcsPrvdrComssn: { Amt: payeeFspCommission } }),
              },
            },
          },
        },
      },
    },
  };
}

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
function buildPacs008Party(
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

function buildAccount(msisdn: string, displayName: string): Pacs008Message['FIToFICstmrCdtTrf']['CdtTrfTxInf']['DbtrAcct'] {
  return { Id: { Othr: [{ Id: msisdn, SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: displayName };
}

/**
 * Only one confirmed `{scenario, initiatorType} → Purp.Cd` mapping exists
 * (FSD §7's worked example: `TRANSFER`/`CONSUMER` → `MP2P`) - there is no
 * general translation table in the FSD, so anything outside that one
 * combination is left unmapped (`Purp` omitted) and flagged, rather than
 * guessed at.
 */
const CONFIRMED_PURPOSE_CODES: Readonly<Record<string, string>> = { 'TRANSFER|CONSUMER': 'MP2P' };

function resolvePurposeCode(scenario: string | undefined, initiatorType: string | undefined, envelopeId: string): string | undefined {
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

/**
 * Pure field mapping (FSD §6.4.3/§6.5, §7's worked pacs.008 sample) - no
 * network I/O, though it does decode the envelope's own `ilpPacket`
 * (`ilp.service.ts`, itself pure/sync). `envelope` is the Transfer prepare;
 * `state` is the correlation entry, expected to already carry `quote` and
 * `quoteCallback` from earlier stages of the same leg (US-PPA-06).
 *
 * Deliberately deferred, not built here (see README's US-PPA-10 Todos):
 * the full FSD §6.4.3 degraded-fallback table beyond what's implemented
 * below, and the post-send `transferId → {InstrId, EndToEndId}` write for
 * US-PPA-11 (there is no real send yet to write "after").
 *
 * `Cdtr.Nm`/`CdtrAcct.Nm` flag: FSD §7's own worked pacs.008 sample shows a
 * real name ("Chikondi Banda") for the payee, sourced from the `PUT
 * /parties` capture the same document elsewhere flags as *not* a real
 * Kafka event this pipeline consumes (Open Item #4). No reliable payee-name
 * source exists per that same open item, so this degrades to the payee's
 * MSISDN (from the decoded ILP packet) instead, exactly as pain.001's
 * `Cdtr.Nm` already does - a known, flagged deviation from §7's literal
 * sample value, not a bug.
 */
interface DecodedIlpFields {
  transactionId: string | undefined;
  payeeMsisdn: string | undefined;
  payerMsisdn: string | undefined;
  advisoryInitiatorType: string | undefined;
}

/** Decodes the prepare's `ilpPacket` and pulls out the fields pacs.008 needs from it, logging the degraded case rather than throwing. */
function readDecodedIlpFields(body: unknown, envelopeId: string): DecodedIlpFields {
  const ilpPacketRaw = readString(body, ['ilpPacket']);
  const decoded = ilpPacketRaw === undefined ? undefined : decodeIlpPacketData(ilpPacketRaw);
  if (decoded === undefined) {
    loggerService.warn(
      `pacs.008 for ${envelopeId}: ilpPacket missing or undecodable - emitting degraded (no decoded transactionId/payee identity)`,
      'buildPacs008',
    );
    return { transactionId: undefined, payeeMsisdn: undefined, payerMsisdn: undefined, advisoryInitiatorType: undefined };
  }
  return {
    transactionId: readString(decoded, ['transactionId']),
    payeeMsisdn: readString(decoded, ['payee', 'partyIdInfo', 'partyIdentifier']),
    payerMsisdn: readString(decoded, ['payer', 'partyIdInfo', 'partyIdentifier']),
    advisoryInitiatorType: readString(decoded, ['transactionType', 'initiatorType']),
  };
}

/** `Amt.InstdAmt`/`XchgRate` both derive from the same agreed FX-quote-callback pair - absent together for a domestic-currency transfer (FSD §7), not independently. */
function resolveFxAmounts(fxQuoteCallback: Record<string, unknown> | undefined): {
  instdAmt?: { Amt: number; Ccy: string };
  xchgRate?: string;
} {
  const source = readMoney(fxQuoteCallback, ['conversionTerms', 'sourceAmount']);
  const target = readMoney(fxQuoteCallback, ['conversionTerms', 'targetAmount']);
  if (source === undefined || target === undefined || target.Amt === ZERO_AMOUNT) return {};
  return { instdAmt: source, xchgRate: String(source.Amt / target.Amt) };
}

// eslint-disable-next-line complexity -- a wide, mostly-independent field mapping (many optional-field ternaries, not tangled control flow); ilpPacket decode and FX-amount derivation already factored out above
export function buildPacs008(envelope: Pick<EventEnvelope, 'id' | 'body'>, state: TransactionState, pin: Pin): Pacs008Message {
  const { body } = envelope;
  const { quote, quoteCallback, fxQuoteCallback } = state;
  const ilp = readDecodedIlpFields(body, envelope.id);

  const authoritativeInitiatorType = readString(quote, ['transactionType', 'initiatorType']);
  if (
    authoritativeInitiatorType !== undefined &&
    ilp.advisoryInitiatorType !== undefined &&
    authoritativeInitiatorType !== ilp.advisoryInitiatorType
  ) {
    loggerService.warn(
      `pacs.008 for ${envelope.id}: transactionType.initiatorType mismatch - quote request says ${authoritativeInitiatorType}, decoded ILP packet says ${ilp.advisoryInitiatorType} (quote request is authoritative, FSD §7)`,
      'buildPacs008',
    );
  }

  const payerName = readComplexName(quote, ['payer', 'personalInfo', 'complexName']) ?? '';
  const payerBirthDt = readString(quote, ['payer', 'personalInfo', 'dateOfBirth']);
  const payerMsisdn = ilp.payerMsisdn ?? readString(quote, ['payer', 'partyIdInfo', 'partyIdentifier']) ?? '';
  const payerDisplayName = readString(quote, ['payer', 'name']) ?? payerName;
  const payeeMsisdn = ilp.payeeMsisdn ?? '';

  const settlementAmount = readMoney(body, ['amount']) ?? { Amt: ZERO_AMOUNT, Ccy: '' };
  const { instdAmt, xchgRate } = resolveFxAmounts(fxQuoteCallback);

  const payerFsp = readString(body, ['payerFsp']) ?? '';
  const payeeFsp = readString(body, ['payeeFsp']) ?? '';
  const payeeFspFee = readMoney(quoteCallback, ['payeeFspFee']);
  const sttlmMtd = resolveSttlmMtd(quoteCallback);
  const chrgBr = resolveChrgBr(quoteCallback);
  const expiration = readString(body, ['expiration']);
  const purposeCode = resolvePurposeCode(readString(quote, ['transactionType', 'scenario']), authoritativeInitiatorType, envelope.id);
  const note = readString(quote, ['note']);

  return {
    TxTp: 'pacs.008.001.10',
    FIToFICstmrCdtTrf: {
      GrpHdr: {
        MsgId: pin.msgId,
        CreDtTm: pin.creDtTm,
        NbOfTxs: 1,
        ...(sttlmMtd === undefined ? {} : { SttlmInf: { SttlmMtd: sttlmMtd } }),
      },
      CdtTrfTxInf: {
        PmtId: { InstrId: envelope.id, EndToEndId: ilp.transactionId ?? '' },
        IntrBkSttlmAmt: { Amt: settlementAmount },
        ...(instdAmt === undefined ? {} : { InstdAmt: { Amt: instdAmt } }),
        ...(chrgBr === undefined ? {} : { ChrgBr: chrgBr }),
        ...(xchgRate === undefined ? {} : { XchgRate: xchgRate }),
        ...(payeeFspFee === undefined ? {} : { ChrgsInf: { Amt: payeeFspFee, Agt: { FinInstnId: { ClrSysMmbId: { MmbId: payeeFsp } } } } }),
        InitgPty: buildPacs008Party(payerName, payerBirthDt, payerMsisdn),
        Dbtr: buildPacs008Party(payerName, payerBirthDt, payerMsisdn),
        DbtrAcct: buildAccount(payerMsisdn, payerDisplayName),
        DbtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: payerFsp } } },
        CdtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: payeeFsp } } },
        Cdtr: buildPacs008Party(payeeMsisdn, undefined, payeeMsisdn),
        CdtrAcct: buildAccount(payeeMsisdn, payeeMsisdn),
        ...(purposeCode === undefined ? {} : { Purp: { Cd: purposeCode } }),
      },
      RgltryRptg: { Dtls: { Tp: 'BALANCE OF PAYMENTS', Cd: '100' } },
      ...(note === undefined ? {} : { RmtInf: { Ustrd: note } }),
      SplmtryData: {
        Envlp: {
          Doc: {
            ...(expiration === undefined ? {} : { Xprtn: expiration }),
            InitgPty: { Glctn: { Lat: '0', Long: '0' } },
          },
        },
      },
    },
  };
}

const TRANSFER_STATE_TO_TX_STS: Readonly<Record<string, TxSts>> = { COMMITTED: 'ACSC', ABORTED: 'RJCT', RESERVED: 'ACSP' };

/**
 * FSD §6.5.3: `COMMITTED → ACSC`, not `ACCC` - `COMMITTED` confirms
 * settlement between schemes, not final credit to the payee's own account,
 * so the stronger `ACCC` status would overstate what actually happened.
 * An error callback is always `RJCT`, checked by the caller before this is
 * reached. An unrecognised `transferState` is left unmapped (`undefined`),
 * not guessed - `TxSts` is unconstrained in Tazama's real schema, so a
 * wrong guess would be silently accepted and only fail later, downstream.
 */
function translateTxSts(transferState: string | undefined, envelopeId: string): TxSts | undefined {
  if (transferState === undefined) return undefined;
  const txSts = TRANSFER_STATE_TO_TX_STS[transferState];
  if (txSts === undefined) {
    loggerService.warn(
      `pacs.002 for ${envelopeId}: unrecognised transferState "${transferState}" - TxSts omitted rather than guessed`,
      'buildPacs002',
    );
  }
  return txSts;
}

/**
 * `OrgnlInstrId`/`OrgnlEndToEndId` resolve from the cached mapping
 * `dispatch.service.ts` writes back after a successful pacs.008 send (FSD
 * §6.4.5, wired in US-PPA-13) - PPA never assumes `transactionId` ==
 * `transferId`. This function itself has nothing to fall back to (it's a
 * pure mapping step, no I/O) - by the time `buildPacs002` is called,
 * `pipeline.service.ts`'s `resolveTransferState` (US-PPA-16, R-04) has
 * already guaranteed `pacs008SentIds` is present, either from the live
 * cache or the parked-correlation store, refusing the send entirely
 * otherwise. The `undefined` branch below is defensive only in the real
 * pipeline - still exercised directly in `translation.service.test.ts`.
 */
function resolveOriginalIds(state: TransactionState, envelopeId: string): { OrgnlInstrId: string; OrgnlEndToEndId: string } {
  if (state.pacs008SentIds === undefined) {
    loggerService.warn(
      `pacs.002 for ${envelopeId}: no cached pacs.008 identifier mapping found - OrgnlInstrId/OrgnlEndToEndId will be empty`,
      'buildPacs002',
    );
    return { OrgnlInstrId: '', OrgnlEndToEndId: '' };
  }
  return { OrgnlInstrId: state.pacs008SentIds.instrId, OrgnlEndToEndId: state.pacs008SentIds.endToEndId };
}

/**
 * Pure field mapping (FSD §6.4.3/§6.5/§6.5.3, §7's worked pacs.002 sample) -
 * no I/O. `envelope` is the Transfer fulfil, or any error callback (per the
 * AC, both trigger this same message). `fspiop-source`/`fspiop-destination`
 * are read from the envelope's own headers, not the body - and the
 * direction reverses relative to pacs.008 (the instructing agent here is
 * the payee DFSP, since the fulfil/error flows payee → payer).
 */
export function buildPacs002(
  envelope: Pick<EventEnvelope, 'id' | 'body' | 'fspiop-source' | 'fspiop-destination' | 'error'>,
  state: TransactionState,
  pin: Pin,
): Pacs002Message {
  const isError = envelope.error !== undefined;
  if (isError && envelope.error !== undefined) {
    // Error code/description are audit-log-only (FSD AC: Tazama's pacs.002 has no StsRsnInf field - including one would be silently stripped).
    loggerService.warn(
      `pacs.002 for ${envelope.id}: error callback (${envelope.error.code}: ${envelope.error.description}) - TxSts: RJCT`,
      'buildPacs002',
    );
  }

  const txSts = isError ? 'RJCT' : translateTxSts(readString(envelope.body, ['transferState']), envelope.id);
  const { OrgnlInstrId, OrgnlEndToEndId } = resolveOriginalIds(state, envelope.id);
  const instgAgtMmbId = envelope['fspiop-source'];
  const instdAgtMmbId = envelope['fspiop-destination'] ?? '';
  const payeeFspFee = isError ? undefined : readMoney(state.quoteCallback, ['payeeFspFee']);
  const completedTimestamp = isError ? undefined : readString(envelope.body, ['completedTimestamp']);

  return {
    TxTp: 'pacs.002.001.12',
    FIToFIPmtSts: {
      GrpHdr: { MsgId: pin.msgId, CreDtTm: pin.creDtTm },
      TxInfAndSts: {
        OrgnlInstrId,
        OrgnlEndToEndId,
        ...(txSts === undefined ? {} : { TxSts: txSts }),
        ChrgsInf: payeeFspFee === undefined ? [] : [{ Amt: payeeFspFee, Agt: { FinInstnId: { ClrSysMmbId: { MmbId: instgAgtMmbId } } } }],
        ...(completedTimestamp === undefined ? {} : { AccptncDtTm: completedTimestamp }),
        InstgAgt: { FinInstnId: { ClrSysMmbId: { MmbId: instgAgtMmbId } } },
        InstdAgt: { FinInstnId: { ClrSysMmbId: { MmbId: instdAgtMmbId } } },
      },
    },
  };
}
