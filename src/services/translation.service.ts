import { ulid } from 'ulid';
import { mergeState } from '../clients/cache.js';
import type { EventEnvelope } from '../interfaces/event-envelope.js';
import type { MergeableField, TransactionState } from '../interfaces/correlation.js';
import type { Pacs002Message, Pacs008Message, TxSts } from '../interfaces/translation.js';
import { decodeIlpPacketData } from './ilp.service.js';
import { loggerService } from '../logger.js';
import { recordPacs008RawPartyId } from './metrics.service.js';

import {
  ZERO_AMOUNT,
  buildAccount,
  buildPacs008Party,
  readComplexName,
  readFxPair,
  readMoney,
  readString,
  resolveChrgBr,
  resolveDebtorName,
  resolvePurposeCode,
  resolveSttlmMtd,
  type Pin,
} from './translation-helpers.js';

// The quote-stage builders live in their own module (see translation-helpers.ts) - re-exported so existing imports keep working.
export { buildPain001, buildPain013 } from './quote-translation.service.js';

/**
 * Resolves a translated message's pinned `GrpHdr.MsgId`/`CreDtTm`,
 * generating and persisting them only on first assembly (FSD §6.5.4) - a
 * retry (the startup sweep re-running this same envelope) must reuse the
 * exact same values, never regenerate. One pin field per message type
 * (`pain001Pin`, `pain013Pin`, ...) - see `interfaces/correlation.ts`'s doc
 * comment for why this isn't a shared map.
 */
interface ResolvePinArgs {
  field: MergeableField;
  existing: Pin | undefined;
  anchor: string;
  correlationId: string;
  authoredCreDtTm?: string | undefined;
}

async function resolvePin(args: ResolvePinArgs): Promise<Pin> {
  if (args.existing !== undefined) return args.existing;
  const pin: Pin = { msgId: ulid(), creDtTm: args.authoredCreDtTm ?? new Date().toISOString() };
  // `mergeState` takes a plain `Record<string, unknown>` payload; spreading rather than
  // passing `pin` directly avoids widening `Pin` itself to carry an index signature.
  await mergeState(args.anchor, args.correlationId, args.field, { ...pin });
  return pin;
}

// For pacs.002 the inbound TRANSFER callback body carries the counterparty's
// authored GrpHdr.CreDtTm already in ISO 20022 shape. Prefer that over
// new Date() so the stamped pacs.002 reflects the real settlement time the
// counterparty asserted, not PPA's own ingestion time. This matters for
// time-window rules (010, 017, 076) that key their histograms on CreDtTm;
// using ingestion time collapses the baseline to a single bucket during
// Kafka replay. Falls back to new Date() when the field is missing or not
// a string, preserving current behaviour for callbacks that don't carry it.
function readAuthoredPacs002CreDtTm(envelope: EventEnvelope | undefined): string | undefined {
  const body = envelope?.body as { GrpHdr?: { CreDtTm?: unknown } } | undefined;
  const cre = body?.GrpHdr?.CreDtTm;
  return typeof cre === 'string' ? cre : undefined;
}

// For pacs.008 the inbound TRANSFER request body doesn't carry a direct
// GrpHdr.CreDtTm (it's a Mojaloop API-shape payload, not ISO). It does
// carry `body.expiration` (and the ILP packet's own `expiration`), which
// are the transfer's quote-expiration timestamp. For UAT replay the
// EXPIRATION field preserves the relative spacing of consecutive
// transactions (every TC's trigger has an expiration ~N seconds after the
// pack's authored txn time, offset is consistent within a transaction),
// so using it as the pacs.008 CreDtTm keeps time-window rules like rule-076
// (which reads pacs.008 CreDtTm to compute gap-since-last) accurate.
// Falls back to new Date() when expiration isn't on the envelope.
function readAuthoredPacs008CreDtTm(envelope: EventEnvelope | undefined): string | undefined {
  const body = envelope?.body as { expiration?: unknown } | undefined;
  const exp = body?.expiration;
  return typeof exp === 'string' ? exp : undefined;
}

export async function resolvePain001Pin(anchor: string, correlationId: string, state: TransactionState): Promise<Pin> {
  return await resolvePin({ field: 'pain001Pin', existing: state.pain001Pin, anchor, correlationId });
}

export async function resolvePain013Pin(anchor: string, correlationId: string, state: TransactionState): Promise<Pin> {
  return await resolvePin({ field: 'pain013Pin', existing: state.pain013Pin, anchor, correlationId });
}

export async function resolvePacs008Pin(
  anchor: string,
  correlationId: string,
  state: TransactionState,
  envelope?: EventEnvelope,
): Promise<Pin> {
  return await resolvePin({
    field: 'pacs008Pin',
    existing: state.pacs008Pin,
    anchor,
    correlationId,
    authoredCreDtTm: readAuthoredPacs008CreDtTm(envelope),
  });
}

export async function resolvePacs002Pin(
  anchor: string,
  correlationId: string,
  state: TransactionState,
  envelope?: EventEnvelope,
): Promise<Pin> {
  return await resolvePin({
    field: 'pacs002Pin',
    existing: state.pacs002Pin,
    anchor,
    correlationId,
    authoredCreDtTm: readAuthoredPacs002CreDtTm(envelope),
  });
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
      `pacs.008 for ${envelopeId}: ilpPacket missing or undecodable - emitting degraded (no decoded transactionId; party identity from the cached quote only)`,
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

/**
 * The cached quote's identifiers are MLA-tokenized; the ILP packet's are raw. Preferring the quote
 * keeps pacs.008's account ids identical to pain.001/pain.013's, so TMS resolves them to the same
 * account holder. Raw ILP is a counted, logged fallback for when no quote identifier was cached.
 */
function resolvePartyMsisdn(
  quote: Record<string, unknown> | undefined,
  ilpValue: string | undefined,
  role: 'payer' | 'payee',
  envelopeId: string,
): string {
  const fromQuote = readString(quote, [role, 'partyIdInfo', 'partyIdentifier']);
  if (fromQuote !== undefined) return fromQuote;
  if (ilpValue !== undefined) {
    recordPacs008RawPartyId(role);
    loggerService.warn(
      `pacs.008 for ${envelopeId}: no cached quote ${role} identifier - using raw ILP value, account id will not match pain.001/pain.013`,
      'buildPacs008',
    );
  }
  return ilpValue ?? '';
}

/** `Amt.InstdAmt`/`XchgRate` both derive from the same agreed FX-quote-callback pair - absent together for a domestic-currency transfer (FSD §7), not independently. */
function resolveFxAmounts(fxQuoteCallback: Record<string, unknown> | undefined): {
  instdAmt?: { Amt: number; Ccy: string };
  xchgRate?: string;
} {
  const pair = readFxPair(fxQuoteCallback);
  return pair === undefined ? {} : { instdAmt: pair.source, xchgRate: String(pair.source.Amt / pair.target.Amt) };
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

  // D10 (markdowns/03_pacs008_mapping.md): Dbtr.Nm joins complexName's firstName/middleName/lastName,
  // falling back to payer.name. Found in review: real captures (samples/mla-to-ppa-event-envelopes.md)
  // send complexName as one opaque PII-tokenized string, not the {firstName,middleName,lastName}
  // object - readComplexName can't decompose that, so Dbtr.Nm/InitgPty came out empty and the message
  // dead-lettered on the field-completeness check, even though payer.name was there the whole time.
  const payerName =
    readComplexName(quote, ['payer', 'personalInfo', 'complexName']) ??
    readString(quote, ['payer', 'name']) ??
    resolveDebtorName(quote) ??
    '';
  const payerBirthDt = readString(quote, ['payer', 'personalInfo', 'dateOfBirth']);
  const payerMsisdn = resolvePartyMsisdn(quote, ilp.payerMsisdn, 'payer', envelope.id);
  const payerDisplayName = readString(quote, ['payer', 'name']) ?? payerName;
  const payeeMsisdn = resolvePartyMsisdn(quote, ilp.payeeMsisdn, 'payee', envelope.id);

  const settlementAmount = readMoney(body, ['amount']) ?? { Amt: ZERO_AMOUNT, Ccy: '' };
  const { instdAmt, xchgRate } = resolveFxAmounts(fxQuoteCallback);

  const payerFsp = readString(body, ['payerFsp']) ?? '';
  const payeeFsp = readString(body, ['payeeFsp']) ?? '';
  const payeeFspFee = readMoney(quoteCallback, ['payeeFspFee']);
  // Both fall back per markdowns/03_pacs008_mapping.md's documented rule (SttlmMtd -> "CLRG",
  // ChrgBr -> "SLEV") rather than omitting the field - found in review: none of the samples/ doc's
  // five real DRPP captures carry an extensionList at all, so both were always omitted, and both
  // are schema-required, so every one of those five dead-lettered on this alone.
  const sttlmMtd = resolveSttlmMtd(quoteCallback) ?? 'CLRG';
  const chrgBr = resolveChrgBr(quoteCallback) ?? 'SLEV';
  const expiration = readString(body, ['expiration']);
  const purposeCode = resolvePurposeCode(readString(quote, ['transactionType', 'scenario']), authoritativeInitiatorType, envelope.id);
  // Defaults to "" per the same mapping doc's documented rule ("`""` if absent") rather than
  // omitting RmtInf entirely - schema-required, and none of the samples/ doc's real captures carry
  // a `note` field.
  const note = readString(quote, ['note']) ?? '';

  return {
    TxTp: 'pacs.008.001.10',
    FIToFICstmrCdtTrf: {
      GrpHdr: {
        MsgId: pin.msgId,
        CreDtTm: pin.creDtTm,
        NbOfTxs: 1,
        SttlmInf: { SttlmMtd: sttlmMtd },
      },
      CdtTrfTxInf: {
        PmtId: { InstrId: envelope.id, EndToEndId: ilp.transactionId ?? '' },
        IntrBkSttlmAmt: { Amt: settlementAmount },
        ...(instdAmt === undefined ? {} : { InstdAmt: { Amt: instdAmt } }),
        ChrgBr: chrgBr,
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
      RmtInf: { Ustrd: note },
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

const TRANSFER_STATE_TO_TX_STS: Readonly<Record<string, TxSts>> = {
  COMMITTED: 'ACSC',
  ABORTED: 'RJCT',
  RESERVED: 'ACSP',
  // ISO-egress shorthand codes - found in review via samples/mla-to-ppa-event-envelopes.md's real
  // DRPP captures: the TRANSFER callback's real body is the same ISO-transformed egress shape
  // FXTRANSFER's callback already uses (`TxInfAndSts.TxSts`, not `body.transferState` -
  // classification.service.ts's `extractDirectAnchor` doc comment already flagged this wire
  // duality for FXTRANSFER; TRANSFER turns out to carry it too). Only `COMM`/`RESV` observed
  // (golden path only, no error capture in this set) - mapped by direct analogy to the
  // FSPIOP-native codes above (COMM~COMMITTED, RESV~RESERVED), same caveat
  // `04_pacs002_mapping.md`'s own Row 7 already flags: the rejected/error path is
  // spec-derived, not sample-verified, so no ABORTED-equivalent shorthand is guessed here.
  COMM: 'ACSC',
  RESV: 'ACSP',
};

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
 * `transferState` (FSPIOP-native, `body.transferState`) or the ISO-egress
 * shape's `TxInfAndSts.TxSts` - whichever the real body carries. See
 * `TRANSFER_STATE_TO_TX_STS`'s doc comment for why both exist.
 */
function readTransferState(body: unknown): string | undefined {
  return readString(body, ['transferState']) ?? readString(body, ['TxInfAndSts', 'TxSts']);
}

/** `completedTimestamp` (FSPIOP-native) or the ISO-egress shape's `TxInfAndSts.PrcgDt.DtTm`. */
function readCompletedTimestamp(body: unknown): string | undefined {
  return readString(body, ['completedTimestamp']) ?? readString(body, ['TxInfAndSts', 'PrcgDt', 'DtTm']);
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

  const txSts = isError ? 'RJCT' : translateTxSts(readTransferState(envelope.body), envelope.id);
  const { OrgnlInstrId, OrgnlEndToEndId } = resolveOriginalIds(state, envelope.id);
  const instgAgtMmbId = envelope['fspiop-source'];
  const instdAgtMmbId = envelope['fspiop-destination'] ?? '';
  const payeeFspFee = isError ? undefined : readMoney(state.quoteCallback, ['payeeFspFee']);
  const completedTimestamp = isError ? undefined : readCompletedTimestamp(envelope.body);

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
