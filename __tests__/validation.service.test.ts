import { describe, expect, it } from '@jest/globals';
import { serializeIlpPrepare } from 'ilp-packet';
import type { Pacs002Message, Pain001Message, Pain013Message } from '../src/interfaces/translation.js';
import type { TransactionState } from '../src/interfaces/correlation.js';

/** Same real ILP v4 Prepare construction as translation.service.test.ts. */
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

const {
  checkPacs008Completeness,
  checkPain001Completeness,
  checkPain013Completeness,
  validatePacs002,
  validatePacs008,
  validatePain001,
  validatePain013,
} = await import('../src/services/validation.service.js');
const { buildPacs002, buildPacs008, buildPain001, buildPain013 } = await import('../src/services/translation.service.js');

const baseState = (overrides: Partial<TransactionState>): TransactionState => ({
  key: 'anchor-1',
  correlationId: 'corr-1',
  createdAt: '',
  updatedAt: '',
  ...overrides,
});

/**
 * Real Tazama pain.001/pain.013/pacs.002 require considerably more than
 * this codebase's own message interfaces declare (`interfaces/translation.ts`'s
 * own doc comments already flag this) - these fixtures satisfy the pinned
 * schemas' full `required` chains, verified against the actual compiled
 * validators before being written here, not guessed. They exist only to
 * prove `validate*` correctly *accepts* a genuinely complete message - the
 * "currently built output fails" tests below are what documents today's
 * real, already-known gap. `as unknown as` because these fixtures are
 * deliberately wider than this codebase's own (intentionally narrower)
 * message interfaces.
 */
const fullParty = {
  Nm: 'Test',
  Id: {
    PrvtId: {
      DtAndPlcOfBirth: { BirthDt: '1984-01-01', CityOfBirth: 'Lilongwe', CtryOfBirth: 'MW' },
      Othr: [{ Id: '1', SchmeNm: { Prtry: 'MSISDN' } }],
    },
  },
  CtctDtls: { MobNb: '1' },
};

const fullPain001 = {
  TxTp: 'pain.001.001.11',
  CstmrCdtTrfInitn: {
    GrpHdr: { MsgId: 'm', CreDtTm: 't', NbOfTxs: 1, InitgPty: fullParty },
    PmtInf: {
      PmtInfId: 'p',
      PmtMtd: 'TRF',
      ReqdAdvcTp: { DbtAdvc: { Cd: 'ADWD', Prtry: 'x' } },
      ReqdExctnDt: { Dt: '2025-01-01', DtTm: '2025-01-01T00:00:00Z' },
      Dbtr: fullParty,
      DbtrAcct: { Id: { Othr: [{ Id: '1', SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: 'n' },
      DbtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: 'fsp' } } },
      CdtTrfTxInf: {
        PmtId: { EndToEndId: 'e2e' },
        PmtTpInf: { CtgyPurp: { Prtry: 'x' } },
        Amt: { InstdAmt: { Amt: { Amt: 1, Ccy: 'ZMW' } }, EqvtAmt: { Amt: { Amt: 1, Ccy: 'ZMW' }, CcyOfTrf: 'ZMW' } },
        ChrgBr: 'CRED',
        CdtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: 'fsp2' } } },
        Cdtr: fullParty,
        CdtrAcct: { Id: { Othr: [{ Id: '2', SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: 'n2' },
        Purp: { Cd: 'MP2P' },
        RgltryRptg: { Dtls: { Tp: 'BALANCE OF PAYMENTS', Cd: '100' } },
        RmtInf: { Ustrd: 'note' },
        SplmtryData: {
          Envlp: {
            Doc: {
              Dbtr: { FrstNm: 'a', MddlNm: 'b', LastNm: 'c', MrchntClssfctnCd: 'x' },
              Cdtr: { FrstNm: 'a', MddlNm: 'b', LastNm: 'c', MrchntClssfctnCd: 'x' },
              DbtrFinSvcsPrvdrFees: { Ccy: 'ZMW', Amt: 0 },
              Xprtn: '2025-01-01T00:00:00Z',
            },
          },
        },
      },
    },
    SplmtryData: { Envlp: { Doc: { InitgPty: { InitrTp: 'CONSUMER', Glctn: { Lat: '0', Long: '0' } } } } },
  },
} as unknown as Pain001Message;

const fullPain013 = {
  TxTp: 'pain.013.001.09',
  CdtrPmtActvtnReq: {
    GrpHdr: { MsgId: 'm', CreDtTm: 't', NbOfTxs: 1, InitgPty: fullParty },
    PmtInf: {
      PmtInfId: 'p',
      PmtMtd: 'TRF',
      ReqdAdvcTp: { DbtAdvc: { Cd: 'ADWD', Prtry: 'x' } },
      ReqdExctnDt: { DtTm: '2025-01-01T00:00:00Z' },
      XpryDt: { DtTm: '2025-01-01T00:00:00Z' },
      Dbtr: fullParty,
      DbtrAcct: { Id: { Othr: [{ Id: '1', SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: 'n' },
      DbtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: 'fsp' } } },
      CdtTrfTxInf: {
        PmtId: { EndToEndId: 'e2e' },
        PmtTpInf: { CtgyPurp: { Prtry: 'x' } },
        Amt: { InstdAmt: { Amt: { Amt: 1, Ccy: 'ZMW' } }, EqvtAmt: { Amt: { Amt: 1, Ccy: 'ZMW' }, CcyOfTrf: 'ZMW' } },
        ChrgBr: 'CRED',
        CdtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: 'fsp2' } } },
        Cdtr: fullParty,
        CdtrAcct: { Id: { Othr: [{ Id: '2', SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: 'n2' },
        Purp: { Cd: 'MP2P' },
        RgltryRptg: { Dtls: { Tp: 'BALANCE OF PAYMENTS', Cd: '100' } },
        SplmtryData: {
          Envlp: {
            Doc: {
              PyeeRcvAmt: { Amt: { Amt: 1, Ccy: 'ZMW' } },
              PyeeFinSvcsPrvdrFee: { Amt: { Amt: 0, Ccy: 'ZMW' } },
              PyeeFinSvcsPrvdrComssn: { Amt: { Amt: 0, Ccy: 'ZMW' } },
            },
          },
        },
      },
    },
    SplmtryData: { Envlp: { Doc: { InitgPty: { Glctn: { Lat: '0', Long: '0' } } } } },
  },
} as unknown as Pain013Message;

const agt = { FinInstnId: { ClrSysMmbId: { MmbId: 'fsp' } } };
const fullPacs002 = {
  TxTp: 'pacs.002.001.12',
  FIToFIPmtSts: {
    GrpHdr: { MsgId: 'm', CreDtTm: 't' },
    TxInfAndSts: { OrgnlInstrId: 'i', OrgnlEndToEndId: 'e', TxSts: 'ACSC', ChrgsInf: [], AccptncDtTm: 't', InstgAgt: agt, InstdAgt: agt },
  },
} as unknown as Pacs002Message;

// Same FSD §7 worked example already used in translation.service.test.ts - a
// genuinely complete pacs.008 output, not a hand-fabricated fixture.
const quoteRequestBody = {
  quoteId: 'q1',
  transactionId: 't1',
  amount: { currency: 'ZMW', amount: '1' },
  payer: {
    partyIdInfo: { partyIdentifier: '16665551002' },
    personalInfo: { complexName: { firstName: 'First', lastName: 'Last' }, dateOfBirth: '1984-01-01' },
    name: 'Display-Test',
  },
  payee: { partyIdInfo: { partyIdentifier: '16665551001' } },
  transactionType: { scenario: 'TRANSFER', initiatorType: 'CONSUMER' },
  note: 'test',
};
const fxQuoteCallbackBody = {
  conversionTerms: { sourceAmount: { currency: 'MWK', amount: '60' }, targetAmount: { currency: 'ZMW', amount: '1' } },
};
const quoteCallbackBody = {
  payeeFspFee: { currency: 'ZMW', amount: '0' },
  extensionList: {
    extension: [
      { key: 'CdtTrfTxInf.ChrgBr', value: 'CRED' },
      { key: 'GrpHdr.SttlmInf.SttlmMtd', value: 'CLRG' },
    ],
  },
};

// A quote request/callback carrying every optional-but-relevant field the real corridor capture does, plus the two the capture lacks
// (payee merchantClassificationCode, and a payer middle name) - so a builder-output test can isolate exactly which fields are still open.
const completeQuoteRequestBody = {
  quoteId: 'q1',
  transactionId: 't1',
  amount: { currency: 'ZMW', amount: '1' },
  expiration: '2025-10-13T13:15:07.827Z',
  payer: {
    partyIdInfo: { partyIdentifier: '16665551002', fspId: 'payer-fsp' },
    personalInfo: { complexName: { firstName: 'First', middleName: 'Middle', lastName: 'Last' }, dateOfBirth: '1984-01-01' },
    name: 'Display-Test',
  },
  payee: { partyIdInfo: { partyIdentifier: '16665551001', fspId: 'payee-fsp' }, merchantClassificationCode: '123' },
  transactionType: { scenario: 'TRANSFER', initiator: 'PAYER', initiatorType: 'CONSUMER' },
  note: 'test',
};
const completeQuoteCallbackBody = {
  ...quoteCallbackBody,
  expiration: '2025-10-13T13:15:08.384Z',
  payeeReceiveAmount: { currency: 'ZMW', amount: '1' },
};

describe('validation.service', () => {
  describe('validatePain001', () => {
    it('accepts a fully schema-complete message with no fields stripped', () => {
      expect(validatePain001(fullPain001, 'env-1')).toEqual({ valid: true });
    });

    it('the real builder output validates end to end (cross-cutting pain mapping pass, all four FSD-owner questions answered) with an FX-quote cached', () => {
      const state = baseState({ fxQuoteCallback: fxQuoteCallbackBody });
      const message = buildPain001({ id: 'q-1', body: completeQuoteRequestBody }, state, { msgId: 'm', creDtTm: 't' });

      expect(validatePain001(message, 'q-1')).toEqual({ valid: true });
    });

    it('defaults ChrgBr/MddlNm/MrchntClssfctnCd rather than requiring them from the quote - still rejected on EqvtAmt alone when no FX quote is cached', () => {
      const message = buildPain001({ id: 'q-1', body: completeQuoteRequestBody }, baseState({}), { msgId: 'm', creDtTm: 't' });

      const result = validatePain001(message, 'q-1');
      expect(result.valid).toBe(false);
      expect(result.errors?.match(/must have required property/gv)).toHaveLength(1);
      expect(result.errors).toContain("'EqvtAmt'");
      for (const field of ["'ChrgBr'", "'MddlNm'", "'MrchntClssfctnCd'"]) expect(result.errors).not.toContain(field);
    });
  });

  describe('validatePain013', () => {
    it('accepts a fully schema-complete message with no fields stripped', () => {
      expect(validatePain013(fullPain013, 'env-1')).toEqual({ valid: true });
    });

    it('accepts the real builder output end to end (cached quote request + FX-quote callback + quote callback) with nothing stripped', () => {
      const state = baseState({ quote: completeQuoteRequestBody, fxQuoteCallback: fxQuoteCallbackBody });
      const message = buildPain013({ id: 'q-1', body: completeQuoteCallbackBody }, state, { msgId: 'm', creDtTm: 't' });

      expect(validatePain013(message, 'q-1')).toEqual({ valid: true });
    });

    it('is rejected only for EqvtAmt when the quote has no FX leg (open FSD-owner question)', () => {
      const state = baseState({ quote: completeQuoteRequestBody });
      const message = buildPain013({ id: 'q-1', body: completeQuoteCallbackBody }, state, { msgId: 'm', creDtTm: 't' });

      const result = validatePain013(message, 'q-1');
      expect(result.valid).toBe(false);
      expect(result.errors?.match(/must have required property/gv)).toHaveLength(1);
      expect(result.errors).toContain("'EqvtAmt'");
    });
  });

  describe('checkPain001Completeness / checkPain013Completeness (the pain counterpart of R-35)', () => {
    it('reports nothing missing for a fully cached quote request', () => {
      const state = baseState({ quote: completeQuoteRequestBody, fxQuoteCallback: fxQuoteCallbackBody });
      expect(
        checkPain001Completeness(buildPain001({ id: 'q-1', body: completeQuoteRequestBody }, state, { msgId: 'm', creDtTm: 't' })),
      ).toEqual([]);
      expect(
        checkPain013Completeness(buildPain013({ id: 'q-1', body: completeQuoteCallbackBody }, state, { msgId: 'm', creDtTm: 't' })),
      ).toEqual([]);
    });

    it('names every empty identity field when the quote request was never cached (schema alone would accept the empty strings)', () => {
      const message = buildPain013({ id: 'q-1', body: completeQuoteCallbackBody }, baseState({}), { msgId: 'm', creDtTm: 't' });

      expect(checkPain013Completeness(message)).toEqual(
        expect.arrayContaining([
          'PmtInfId',
          'PmtId.EndToEndId',
          'Dbtr.Nm',
          'Cdtr.Nm',
          'DbtrAcct.Nm',
          'CdtrAcct.Nm',
          'DbtrAgt.MmbId',
          'CdtrAgt.MmbId',
        ]),
      );
    });

    it('flags an empty payee fspId on pain.001 specifically', () => {
      const { payee: _payee, ...withoutPayee } = completeQuoteRequestBody;
      const message = buildPain001({ id: 'q-1', body: withoutPayee }, baseState({}), { msgId: 'm', creDtTm: 't' });

      expect(checkPain001Completeness(message)).toEqual(expect.arrayContaining(['Cdtr.Nm', 'CdtrAcct.Nm', 'CdtrAgt.MmbId']));
    });
  });

  describe('validatePacs002', () => {
    it('accepts a fully schema-complete message with no fields stripped', () => {
      expect(validatePacs002(fullPacs002, 'env-1')).toEqual({ valid: true });
    });

    it('accepts the real builder output once OrgnlInstrId/OrgnlEndToEndId are resolved from a cached pacs008SentIds', () => {
      const state = baseState({ quoteCallback: quoteCallbackBody, pacs008SentIds: { instrId: 'i', endToEndId: 'e' } });
      const envelope = {
        id: 'transfer-1',
        body: { transferState: 'COMMITTED', completedTimestamp: 't' },
        'fspiop-source': 'fsp-a',
        'fspiop-destination': 'fsp-b',
      };
      const message = buildPacs002(envelope, state, { msgId: 'm', creDtTm: 't' });
      expect(validatePacs002(message, 'transfer-1')).toEqual({ valid: true });
    });

    it("rejects today's real pipeline case: no pacs008SentIds cached yet (US-PPA-10's post-send write isn't wired), so OrgnlInstrId/OrgnlEndToEndId come back empty", () => {
      const envelope = { id: 'transfer-1', body: { transferState: 'COMMITTED' }, 'fspiop-source': 'fsp-a', 'fspiop-destination': 'fsp-b' };
      const message = buildPacs002(envelope, baseState({}), { msgId: 'm', creDtTm: 't' });
      const result = validatePacs002(message, 'transfer-1');
      expect(result.valid).toBe(false);
    });
  });

  describe('validatePacs008 + checkPacs008Completeness', () => {
    const decodedIlp = {
      transactionId: 't1',
      payee: { partyIdInfo: { partyIdentifier: '16665551001' } },
      payer: { partyIdInfo: { partyIdentifier: '16665551002' } },
    };
    const transferPrepareBody = {
      transferId: 't1',
      payerFsp: 'test-mwk-dfsp',
      payeeFsp: 'test-zmw-dfsp',
      amount: { currency: 'ZMW', amount: '1' },
      ilpPacket: buildIlpPacket(decodedIlp),
      expiration: '2025-01-01T00:00:00Z',
    };
    const fullState = baseState({ quote: quoteRequestBody, quoteCallback: quoteCallbackBody, fxQuoteCallback: fxQuoteCallbackBody });

    it("accepts the real builder output built from FSD §7's worked example", () => {
      const envelope = { id: 't1', body: transferPrepareBody };
      const message = buildPacs008(envelope, fullState, { msgId: 'm', creDtTm: 't' });
      expect(validatePacs008(message, 't1').valid).toBe(true);
      expect(checkPacs008Completeness(message)).toEqual([]);
    });

    it('field-completeness check catches an empty Cdtr.Nm/CdtrAcct.Nm - no payee MSISDN available (ilpPacket undecodable and no payee on the cached quote)', () => {
      const envelope = { id: 't1', body: { ...transferPrepareBody, ilpPacket: 'not-a-real-packet' } };
      const { payee: _payee, ...quoteWithoutPayee } = quoteRequestBody;
      const state = baseState({ quote: quoteWithoutPayee, quoteCallback: quoteCallbackBody, fxQuoteCallback: fxQuoteCallbackBody });
      const message = buildPacs008(envelope, state, { msgId: 'm', creDtTm: 't' });
      expect(checkPacs008Completeness(message)).toEqual(expect.arrayContaining(['Cdtr.Nm', 'CdtrAcct.Nm']));
    });
  });
});
