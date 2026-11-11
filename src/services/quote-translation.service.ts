import type { EventEnvelope } from '../interfaces/event-envelope.js';
import type { TransactionState } from '../interfaces/correlation.js';
import type { Pain001Message, Pain013Message } from '../interfaces/translation.js';
import { loggerService } from '../logger.js';
import {
  ZERO_AMOUNT,
  buildAccount,
  buildPacs008Party,
  isString,
  readComplexName,
  readExtensionValue,
  readFxPair,
  readMoney,
  readString,
  resolveChrgBr,
  resolveCreditorName,
  resolveDebtorName,
  resolvePurposeCode,
  type Pin,
} from './translation-helpers.js';

/** Quote-stage message builders (US-PPA-08 pain.001 / US-PPA-09 pain.013) - both share the payer/payee/amount blocks below. */

type QuotePmtInf = Pain001Message['CstmrCdtTrfInitn']['PmtInf'];
type QuoteTxInf = QuotePmtInf['CdtTrfTxInf'];

const NAME_PART_SENTINEL = 'BLANK';
// FSD-owner-confirmed (cross-cutting pain mapping pass): pain.001 never has the payee-stated value
// (it arrives later, on the callback) - always defaulted. pain.013 defaults to the same value only
// when the callback itself carries none, flagged as degraded since that's an anomaly there, not expected.
const CHARGE_BEARER_DEFAULT = 'SLEV';
const PAYMENT_METHOD = 'TRA';
const ADVICE_TYPE = { DbtAdvc: { Cd: 'ADWD', Prtry: 'Advice with transaction details' } } as const;
const REGULATORY_REPORTING = { Dtls: { Tp: 'BALANCE OF PAYMENTS', Cd: '100' } } as const;
const GEOLOCATION_SENTINEL = { Lat: '0', Long: '0' } as const;
const NB_OF_TXS = 1;

const datePart = (timestamp: string | undefined): string => {
  const [date = ''] = (timestamp ?? '').split('T');
  return date;
};
const agent = (mmbId: string | undefined): QuotePmtInf['DbtrAgt'] => ({ FinInstnId: { ClrSysMmbId: { MmbId: mmbId ?? '' } } });

/**
 * The payer/payee/account/agent blocks both quote-stage messages share
 * (the FSD's field-mapping reference: "both messages carry the same party
 * and account blocks"), built from the quote *request* body - pain.001
 * passes its own envelope body, pain.013 the cached `state.quote`. Reuses
 * pacs.008's party/account builders (same shape, same sentinels).
 */
function buildQuoteBlocks(
  quote: unknown,
  envelopeId: string,
  label: string,
): {
  dbtr: QuotePmtInf['Dbtr'];
  dbtrAcct: QuotePmtInf['DbtrAcct'];
  dbtrAgt: QuotePmtInf['DbtrAgt'];
  cdtr: QuoteTxInf['Cdtr'];
  cdtrAcct: QuoteTxInf['CdtrAcct'];
  cdtrAgt: QuoteTxInf['CdtrAgt'];
} {
  // D10 (markdowns/03_pacs008_mapping.md), extended by analogy - same source field, same rule, same
  // gap as pacs.008's own Dbtr.Nm: real captures send complexName as one opaque PII-tokenized string,
  // not the {firstName,middleName,lastName} object, so this must fall back to payer.name too.
  const payerName =
    readComplexName(quote, ['payer', 'personalInfo', 'complexName']) ??
    readString(quote, ['payer', 'name']) ??
    resolveDebtorName(quote) ??
    '';
  const payerBirthDt = readString(quote, ['payer', 'personalInfo', 'dateOfBirth']);
  const payerMsisdn = readString(quote, ['payer', 'partyIdInfo', 'partyIdentifier']) ?? '';
  const payerDisplayName = readString(quote, ['payer', 'name']) ?? payerName;
  const payeeMsisdn = readString(quote, ['payee', 'partyIdInfo', 'partyIdentifier']) ?? '';
  const creditorName = resolveCreditorName(quote);

  if (creditorName === undefined) {
    loggerService.warn(
      `${label} for ${envelopeId}: no payee display source found (neither a name nor an MSISDN) - Cdtr.Nm will be empty`,
      'buildQuoteBlocks',
    );
  }

  return {
    dbtr: buildPacs008Party(payerName, payerBirthDt, payerMsisdn),
    dbtrAcct: buildAccount(payerMsisdn, payerDisplayName),
    dbtrAgt: agent(readString(quote, ['payer', 'partyIdInfo', 'fspId'])),
    cdtr: buildPacs008Party(creditorName ?? '', undefined, payeeMsisdn),
    cdtrAcct: buildAccount(payeeMsisdn, creditorName ?? ''),
    cdtrAgt: agent(readString(quote, ['payee', 'partyIdInfo', 'fspId'])),
  };
}

/**
 * `PmtTpInf`/`Purp`, both derived from the quote request's `transactionType`.
 * `Purp.Cd` is emitted only when (scenario, initiatorType) hits a confirmed
 * ISO mapping; `Purp.Prtry` is emitted whenever scenario is present, so
 * downstream rules can branch on the raw Mojaloop scenario string even for
 * WITHDRAWAL/PAYMENT/REFUND/DEPOSIT which have no confirmed Cd. Same pattern
 * as pacs.008's Purp construction.
 */
function buildQuoteTransactionType(quote: unknown, envelopeId: string): { PmtTpInf: QuoteTxInf['PmtTpInf']; Purp?: QuoteTxInf['Purp'] } {
  const scenario = readString(quote, ['transactionType', 'scenario']);
  const initiatorType = readString(quote, ['transactionType', 'initiatorType']);
  const purposeCode = resolvePurposeCode(scenario, initiatorType, envelopeId);
  const purp =
    purposeCode === undefined && scenario === undefined
      ? undefined
      : {
          ...(purposeCode === undefined ? {} : { Cd: purposeCode }),
          ...(scenario === undefined ? {} : { Prtry: scenario }),
        };
  return {
    PmtTpInf: { CtgyPurp: { Prtry: [scenario, initiatorType].filter(isString).join(' ') } },
    ...(purp === undefined ? {} : { Purp: purp }),
  };
}

/**
 * `InstdAmt`/`EqvtAmt` for both quote-stage messages. When an agreed FX
 * quote is cached: `InstdAmt` is the FX **source** amount and `EqvtAmt` the
 * **target** amount (`CcyOfTrf` = target currency; `XchgRateInf` = source
 * currency and `InstdAmt / EqvtAmt`, pain.001 only - pain.013 has no such
 * element and a rate sent there is silently stripped). This matches the
 * FSD's validated worked sample and pacs.008's own `InstdAmt` (consistent
 * chain) - it previously had these inverted, a best-effort guess the old
 * doc comment here flagged as "worth confirming". Without a cached FX
 * callback, `InstdAmt` falls back to the request's own `amount` and
 * `EqvtAmt` is omitted - whether that case should instead be discarded or
 * defaulted is an open FSD-owner question (see README), not decided here.
 */
function resolveQuoteAmounts(quote: unknown, state: TransactionState, includeRate: boolean, context: string): QuoteTxInf['Amt'] {
  const pair = readFxPair(state.fxQuoteCallback);
  if (pair !== undefined) {
    const { source, target } = pair;
    return {
      InstdAmt: { Amt: source },
      EqvtAmt: {
        Amt: target,
        CcyOfTrf: target.Ccy,
        ...(includeRate ? { XchgRateInf: { UnitCcy: source.Ccy, XchgRate: source.Amt / target.Amt } } : {}),
      },
    };
  }
  if (state.fxQuote !== undefined) {
    // discriminateQuote (pipeline.service.ts) already confirmed this leg is cross-border (state.fxQuote is
    // cached) - the agreed FX-quote *callback* just hasn't landed yet. Genuine gap per FSD §6.4.6 ("if FX
    // linkage is present but the FX quote itself never lands, treat it as a genuine gap"), not the no-FX-leg
    // case discriminateQuote already discarded - still degraded/dead-lettered, not invented.
    loggerService.warn(
      `${context}: FX-quote request cached but no agreed FX-quote callback yet - emitting degraded (no EqvtAmt)`,
      'resolveQuoteAmounts',
    );
  }
  return { InstdAmt: { Amt: readMoney(quote, ['amount']) ?? { Amt: ZERO_AMOUNT, Ccy: '' } } };
}

/**
 * Pure field mapping (FSD §6.4.3/§6.5) - no I/O. `envelope` is the QUOTE
 * request; `state` is the correlation entry as of this same processing
 * step (already includes this envelope's own merged body under `quote`,
 * and any cached FX-quote enrichment under `fxQuote`/`fxQuoteCallback`).
 *
 * Every schema-required leaf is populated from the request, an FSD-owner-
 * confirmed default, or a documented constant - see `discriminateQuote`
 * (pipeline.service.ts) for the one case this function never sees: a
 * domestic-currency quote, discarded before mapping rather than reaching
 * here. `Cdtr.MrchntClssfctnCd` still degrades to `BLANK` when the quote's
 * payee carries none - no rule exists for that one yet (README).
 */
export function buildPain001(envelope: Pick<EventEnvelope, 'id' | 'body'>, state: TransactionState, pin: Pin): Pain001Message {
  const { body } = envelope;
  const blocks = buildQuoteBlocks(body, envelope.id, 'pain.001');
  const transactionType = buildQuoteTransactionType(body, envelope.id);
  const expiration = readString(body, ['expiration']);
  // No documented fallback in 01_pain001_mapping.md's own Rule column (unlike pacs.008's explicit
  // "" if absent), but it's the identical source field (body.note, msg 10, same "Copied" provenance)
  // and schema-required - extending pacs.008's documented fallback by direct analogy, not a separate
  // guess. Found in review: real captures (samples/mla-to-ppa-event-envelopes.md) never carry `note`.
  const note = readString(body, ['note']) ?? '';
  const initiatorType = readString(body, ['transactionType', 'initiatorType']);
  const payeeMerchantCode = readString(body, ['payee', 'merchantClassificationCode']);
  const [firstName, middleName, lastName] = ['firstName', 'middleName', 'lastName'].map((part) =>
    readString(body, ['payer', 'personalInfo', 'complexName', part]),
  );

  return {
    TxTp: 'pain.001.001.11',
    CstmrCdtTrfInitn: {
      GrpHdr: { MsgId: pin.msgId, CreDtTm: pin.creDtTm, NbOfTxs: NB_OF_TXS, InitgPty: blocks.dbtr },
      PmtInf: {
        PmtInfId: readString(body, ['quoteId']) ?? '',
        PmtMtd: PAYMENT_METHOD,
        ReqdAdvcTp: ADVICE_TYPE,
        ReqdExctnDt: { Dt: datePart(expiration), DtTm: expiration ?? '' },
        Dbtr: blocks.dbtr,
        DbtrAcct: blocks.dbtrAcct,
        DbtrAgt: blocks.dbtrAgt,
        CdtTrfTxInf: {
          PmtId: { EndToEndId: readString(body, ['transactionId']) ?? '' },
          PmtTpInf: transactionType.PmtTpInf,
          Amt: resolveQuoteAmounts(body, state, true, `pain.001 for ${envelope.id}`),
          ChrgBr: CHARGE_BEARER_DEFAULT,
          CdtrAgt: blocks.cdtrAgt,
          Cdtr: blocks.cdtr,
          CdtrAcct: blocks.cdtrAcct,
          ...(transactionType.Purp === undefined ? {} : { Purp: transactionType.Purp }),
          RgltryRptg: REGULATORY_REPORTING,
          RmtInf: { Ustrd: note },
          SplmtryData: {
            Envlp: {
              Doc: {
                Dbtr: {
                  FrstNm: firstName ?? NAME_PART_SENTINEL,
                  MddlNm: middleName ?? NAME_PART_SENTINEL,
                  LastNm: lastName ?? NAME_PART_SENTINEL,
                  MrchntClssfctnCd: NAME_PART_SENTINEL,
                },
                Cdtr: {
                  FrstNm: NAME_PART_SENTINEL,
                  MddlNm: NAME_PART_SENTINEL,
                  LastNm: NAME_PART_SENTINEL,
                  MrchntClssfctnCd: payeeMerchantCode ?? NAME_PART_SENTINEL,
                },
                DbtrFinSvcsPrvdrFees: { Ccy: readMoney(body, ['amount'])?.Ccy ?? '', Amt: ZERO_AMOUNT },
                ...(expiration === undefined ? {} : { Xprtn: expiration }),
              },
            },
          },
        },
      },
      SplmtryData: {
        Envlp: { Doc: { InitgPty: { ...(initiatorType === undefined ? {} : { InitrTp: initiatorType }), Glctn: GEOLOCATION_SENTINEL } } },
      },
    },
  };
}

/**
 * Pure field mapping (FSD §6.4.3/§6.5) - no I/O. `envelope` is the QUOTE
 * callback; the payer/payee/`quoteId`/`transactionId`/amount blocks come
 * from the cached quote *request* (`state.quote`) - if that never cached
 * (a race, or a callback arriving alone) they degrade to empty and local
 * validation dead-letters the message, never an invented one (R-32).
 * `ChrgBr` is read from the callback's own extension key, falling back to
 * the same `SLEV` default as pain.001 (FSD-owner-confirmed) when the key is
 * absent - logged as degraded there, since the callback normally carries it.
 */
export function buildPain013(envelope: Pick<EventEnvelope, 'id' | 'body'>, state: TransactionState, pin: Pin): Pain013Message {
  const { body } = envelope;
  const { quote } = state;
  if (quote === undefined) {
    loggerService.warn(
      `pain.013 for ${envelope.id}: no cached quote request - payer/payee/quoteId/transactionId will be empty`,
      'buildPain013',
    );
  }
  const callbackChrgBr = resolveChrgBr(body);
  if (callbackChrgBr === undefined) {
    loggerService.warn(
      `pain.013 for ${envelope.id}: no ChrgBr extension key found on the callback - defaulting to ${CHARGE_BEARER_DEFAULT}, degraded`,
      'buildPain013',
    );
  }
  const chrgBr = callbackChrgBr ?? CHARGE_BEARER_DEFAULT;

  const blocks = buildQuoteBlocks(quote, envelope.id, 'pain.013');
  const transactionType = buildQuoteTransactionType(quote, envelope.id);
  const payeeReceiveAmount = readMoney(body, ['payeeReceiveAmount']) ?? { Amt: ZERO_AMOUNT, Ccy: '' };
  const payeeFspFee = readMoney(body, ['payeeFspFee']) ?? { Amt: ZERO_AMOUNT, Ccy: '' };
  const payeeFspCommission = readMoney(body, ['payeeFspCommission']) ?? { Amt: ZERO_AMOUNT, Ccy: payeeReceiveAmount.Ccy };
  const cdtrAgtOverride = readExtensionValue(body, 'CdtTrfTxInf.CdtrAgt.FinInstnId.Othr.Id');
  const { EqvtAmt: eqvtAmt, InstdAmt: instdAmt } = resolveQuoteAmounts(quote, state, false, `pain.013 for ${envelope.id}`);

  return {
    TxTp: 'pain.013.001.09',
    CdtrPmtActvtnReq: {
      GrpHdr: { MsgId: pin.msgId, CreDtTm: pin.creDtTm, NbOfTxs: NB_OF_TXS, InitgPty: blocks.dbtr },
      PmtInf: {
        PmtInfId: readString(quote, ['quoteId']) ?? '',
        PmtMtd: PAYMENT_METHOD,
        ReqdAdvcTp: ADVICE_TYPE,
        // The callback's own scheme-supplied timestamp; PPA's pinned CreDtTm only if the extension key is absent.
        ReqdExctnDt: { DtTm: readExtensionValue(body, 'GrpHdr.CreDtTm') ?? pin.creDtTm },
        XpryDt: { DtTm: readString(body, ['expiration']) ?? '' },
        Dbtr: blocks.dbtr,
        DbtrAcct: blocks.dbtrAcct,
        DbtrAgt: blocks.dbtrAgt,
        CdtTrfTxInf: {
          PmtId: { EndToEndId: readString(quote, ['transactionId']) ?? '' },
          PmtTpInf: transactionType.PmtTpInf,
          Amt: { InstdAmt: instdAmt, ...(eqvtAmt === undefined ? {} : { EqvtAmt: eqvtAmt }) },
          ChrgBr: chrgBr,
          CdtrAgt: cdtrAgtOverride === undefined ? blocks.cdtrAgt : agent(cdtrAgtOverride),
          Cdtr: blocks.cdtr,
          CdtrAcct: blocks.cdtrAcct,
          ...(transactionType.Purp === undefined ? {} : { Purp: transactionType.Purp }),
          RgltryRptg: REGULATORY_REPORTING,
          SplmtryData: {
            Envlp: {
              Doc: {
                PyeeRcvAmt: { Amt: payeeReceiveAmount },
                PyeeFinSvcsPrvdrFee: { Amt: payeeFspFee },
                PyeeFinSvcsPrvdrComssn: { Amt: payeeFspCommission },
              },
            },
          },
        },
      },
      SplmtryData: { Envlp: { Doc: { InitgPty: { Glctn: GEOLOCATION_SENTINEL } } } },
    },
  };
}
