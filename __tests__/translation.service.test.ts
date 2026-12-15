import { beforeEach, describe, expect, it } from '@jest/globals';
import { serializeIlpPrepare } from 'ilp-packet';
import './helpers/ioredis-package-mock.js';
import type { TransactionState } from '../src/interfaces/correlation.js';

const { initializeCacheClient } = await import('../src/clients/cache.js');
const {
  buildPacs002,
  buildPacs008,
  buildPain001,
  buildPain013,
  resolvePacs002Pin,
  resolvePacs008Pin,
  resolvePain001Pin,
  resolvePain013Pin,
} = await import('../src/services/translation.service.js');
const { pacs008RawPartyIdCounter } = await import('../src/services/metrics.service.js');

/** Builds a real ILP v4 Prepare packet, double base64url-encoded per FSD §7's decode chain. */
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

const baseState = (overrides: Partial<TransactionState>): TransactionState => ({
  key: 'anchor-1',
  correlationId: 'corr-1',
  createdAt: '',
  updatedAt: '',
  ...overrides,
});

// Field values mirror FSD §7's worked example (DRPP-GP-01) so the mapping can be checked against known-correct output.
const quoteRequestBody = {
  quoteId: '01K7EV9X2K4F8J90ZWMRHDNCZN',
  transactionId: '01K7EV9TNQ1VKX84N0GSQH6MDD',
  amountType: 'SEND',
  amount: { currency: 'ZMW', amount: '1' },
  expiration: '2025-10-13T13:15:07.827Z',
  payer: {
    partyIdInfo: { partyIdType: 'MSISDN', partyIdentifier: '16665551002', fspId: 'test-mwk-dfsp' },
    personalInfo: {
      complexName: { firstName: 'Firstname-Test', middleName: 'Middlename-Test', lastName: 'Lastname-Test' },
      dateOfBirth: '1984-01-01',
    },
    name: 'Display-Test',
  },
  payee: {
    partyIdInfo: { partyIdType: 'MSISDN', partyIdentifier: '16665551001', fspId: 'test-zmw-dfsp' },
  },
  transactionType: { scenario: 'TRANSFER', initiator: 'PAYER', initiatorType: 'CONSUMER' },
  note: 'test',
};

const fxQuoteCallbackBody = {
  conversionTerms: {
    conversionId: '01K7EV9VS1V41WTE9SC7JCGFZP',
    determiningTransferId: '01K7EV9TNQ1VKX84N0GSQH6MDD',
    sourceAmount: { currency: 'MWK', amount: '60' },
    targetAmount: { currency: 'ZMW', amount: '1' },
  },
};

// Field values mirror FSD §7's worked example quote callback (DRPP-GP-01).
const quoteCallbackBody = {
  expiration: '2025-10-13T13:15:08.384Z',
  transferAmount: { currency: 'ZMW', amount: '1' },
  payeeReceiveAmount: { currency: 'ZMW', amount: '1' },
  payeeFspFee: { currency: 'ZMW', amount: '0' },
  extensionList: {
    extension: [
      { key: 'GrpHdr.MsgId', value: '01K7EV9XM2F00J5V4PZQTKFE38' },
      { key: 'GrpHdr.CreDtTm', value: '2025-10-13T13:14:08.386Z' },
      { key: 'CdtTrfTxInf.ChrgBr', value: 'CRED' },
      { key: 'GrpHdr.SttlmInf.SttlmMtd', value: 'CLRG' },
    ],
  },
};

describe('translation.service', () => {
  describe('buildPain001', () => {
    const pin = { msgId: 'msg-1', creDtTm: '2025-10-13T13:14:07.827Z' };
    const payerParty = {
      Nm: 'Firstname-Test Middlename-Test Lastname-Test',
      Id: {
        PrvtId: {
          DtAndPlcOfBirth: { BirthDt: '1984-01-01', CityOfBirth: 'Unknown', CtryOfBirth: 'ZZ' },
          Othr: [{ Id: '16665551002', SchmeNm: { Prtry: 'MSISDN' } }],
        },
      },
      CtctDtls: { MobNb: '16665551002' },
    };
    const payeeParty = {
      Nm: '16665551001',
      Id: {
        PrvtId: {
          DtAndPlcOfBirth: { BirthDt: '1900-01-01', CityOfBirth: 'Unknown', CtryOfBirth: 'ZZ' },
          Othr: [{ Id: '16665551001', SchmeNm: { Prtry: 'MSISDN' } }],
        },
      },
      CtctDtls: { MobNb: '16665551001' },
    };

    it('maps every field it has a source for from a quote request with no cached FX quote', () => {
      const envelope = { id: '01K7EV9X2K4F8J90ZWMRHDNCZN', body: quoteRequestBody };
      const message = buildPain001(envelope, baseState({}), pin);

      expect(message).toEqual({
        TxTp: 'pain.001.001.11',
        CstmrCdtTrfInitn: {
          GrpHdr: { MsgId: 'msg-1', CreDtTm: '2025-10-13T13:14:07.827Z', NbOfTxs: 1, InitgPty: payerParty },
          PmtInf: {
            PmtInfId: '01K7EV9X2K4F8J90ZWMRHDNCZN',
            PmtMtd: 'TRA',
            ReqdAdvcTp: { DbtAdvc: { Cd: 'ADWD', Prtry: 'Advice with transaction details' } },
            ReqdExctnDt: { Dt: '2025-10-13', DtTm: '2025-10-13T13:15:07.827Z' },
            Dbtr: payerParty,
            DbtrAcct: { Id: { Othr: [{ Id: '16665551002', SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: 'Display-Test' },
            DbtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: 'test-mwk-dfsp' } } },
            CdtTrfTxInf: {
              PmtId: { EndToEndId: '01K7EV9TNQ1VKX84N0GSQH6MDD' },
              PmtTpInf: { CtgyPurp: { Prtry: 'TRANSFER CONSUMER' } },
              // No cached FX-quote callback - InstdAmt falls back to the request's own amount, EqvtAmt is absent.
              Amt: { InstdAmt: { Amt: { Amt: 1, Ccy: 'ZMW' } } },
              ChrgBr: 'SLEV', // FSD-owner-confirmed default - pain.001 never has the payee-stated value (it arrives on the callback)
              CdtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: 'test-zmw-dfsp' } } },
              Cdtr: payeeParty,
              CdtrAcct: { Id: { Othr: [{ Id: '16665551001', SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: '16665551001' },
              Purp: { Cd: 'MP2P' },
              RgltryRptg: { Dtls: { Tp: 'BALANCE OF PAYMENTS', Cd: '100' } },
              RmtInf: { Ustrd: 'test' },
              SplmtryData: {
                Envlp: {
                  Doc: {
                    Dbtr: { FrstNm: 'Firstname-Test', MddlNm: 'Middlename-Test', LastNm: 'Lastname-Test', MrchntClssfctnCd: 'BLANK' },
                    // This capture's payee carries no merchantClassificationCode - BLANK (FSD-owner-confirmed default).
                    Cdtr: { FrstNm: 'BLANK', MddlNm: 'BLANK', LastNm: 'BLANK', MrchntClssfctnCd: 'BLANK' },
                    DbtrFinSvcsPrvdrFees: { Ccy: 'ZMW', Amt: 0 },
                    Xprtn: '2025-10-13T13:15:07.827Z',
                  },
                },
              },
            },
          },
          SplmtryData: { Envlp: { Doc: { InitgPty: { InitrTp: 'CONSUMER', Glctn: { Lat: '0', Long: '0' } } } } },
        },
      });
    });

    it('defaults ChrgBr to SLEV (FSD-owner-confirmed) - pain.001 never has the payee-stated value', () => {
      const message = buildPain001({ id: 'q-1', body: quoteRequestBody }, baseState({}), pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.ChrgBr).toBe('SLEV');
    });

    it('degrades Cdtr.Nm to the payee MSISDN (FSD Open Item #4)', () => {
      const message = buildPain001({ id: 'q-1', body: quoteRequestBody }, baseState({}), pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Cdtr.Nm).toBe('16665551001');
    });

    it('populates InstdAmt/EqvtAmt from the cached FXQUOTE callback per the validated worked sample: InstdAmt = FX source, EqvtAmt = target, rate = source ÷ target', () => {
      const state = baseState({ fxQuoteCallback: fxQuoteCallbackBody });
      const message = buildPain001({ id: 'q-1', body: quoteRequestBody }, state, pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Amt).toEqual({
        InstdAmt: { Amt: { Amt: 60, Ccy: 'MWK' } },
        EqvtAmt: { Amt: { Amt: 1, Ccy: 'ZMW' }, CcyOfTrf: 'ZMW', XchgRateInf: { UnitCcy: 'MWK', XchgRate: 60 } },
      });
    });

    it('omits EqvtAmt (degraded) when determiningTransferId is present but no FX-quote callback is cached', () => {
      const envelope = { id: 'q-1', body: { ...quoteRequestBody, determiningTransferId: quoteRequestBody.transactionId } };
      const message = buildPain001(envelope, baseState({}), pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Amt.EqvtAmt).toBeUndefined();
    });

    it('omits EqvtAmt when only the FXQUOTE request (no agreed amount yet) is cached', () => {
      const state = baseState({
        fxQuote: { conversionTerms: { sourceAmount: { currency: 'MWK', amount: '60' }, targetAmount: { currency: 'ZMW' } } },
      });
      const message = buildPain001({ id: 'q-1', body: quoteRequestBody }, state, pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Amt.EqvtAmt).toBeUndefined();
    });

    it('defaults Dbtr.MddlNm to BLANK when the payer has no middle name (FSD-owner-confirmed)', () => {
      const body = {
        ...quoteRequestBody,
        payer: {
          ...quoteRequestBody.payer,
          personalInfo: { complexName: { firstName: 'First', lastName: 'Last' }, dateOfBirth: '1984-01-01' },
        },
      };
      const message = buildPain001({ id: 'q-1', body }, baseState({}), pin);

      const { Dbtr } = message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.SplmtryData.Envlp.Doc;
      expect(Dbtr).toEqual({ FrstNm: 'First', MddlNm: 'BLANK', LastNm: 'Last', MrchntClssfctnCd: 'BLANK' });
    });

    it("copies the payee's merchantClassificationCode when the quote carries one", () => {
      const body = {
        ...quoteRequestBody,
        payee: { ...quoteRequestBody.payee, merchantClassificationCode: '123' },
      };
      const message = buildPain001({ id: 'q-1', body }, baseState({}), pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.SplmtryData.Envlp.Doc.Cdtr.MrchntClssfctnCd).toBe('123');
    });

    // Regression coverage for a real gap found via samples/mla-to-ppa-event-envelopes.md's real DRPP
    // captures: complexName arrives as one opaque PII-tokenized string there, not the
    // {firstName,middleName,lastName} object the golden-path fixture uses - D10
    // (markdowns/03_pacs008_mapping.md) says Dbtr.Nm must fall back to payer.name in that case.
    it("falls back to payer.name for Dbtr.Nm/InitgPty when personalInfo.complexName can't be decomposed into name parts (D10, extended by analogy from pacs.008)", () => {
      const body = { ...quoteRequestBody, payer: { ...quoteRequestBody.payer, personalInfo: { complexName: 'tkn_opaque_payer_name' } } };
      const message = buildPain001({ id: 'q-1', body }, baseState({}), pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.Dbtr.Nm).toBe('Display-Test');
      expect(message.CstmrCdtTrfInitn.GrpHdr.InitgPty.Nm).toBe('Display-Test');
    });

    // Regression coverage for a real gap found via samples/mla-to-ppa-event-envelopes.md's
    // Transaction 5, documented there as "a real, naturally-occurring variant, not an injected
    // fault": the payer carries only partyIdInfo, no personalInfo and no name at all - both D10
    // sources genuinely absent, not just undecomposable, mirroring the payee's own already-
    // confirmed MSISDN degrade (FSD Open Item #4, resolveCreditorName) but on the payer side.
    it('degrades Dbtr.Nm/InitgPty to the payer MSISDN when the quote has neither personalInfo.complexName nor payer.name', () => {
      const { name: _name, ...payerWithoutName } = quoteRequestBody.payer;
      const body = { ...quoteRequestBody, payer: { ...payerWithoutName, personalInfo: undefined } };
      const message = buildPain001({ id: 'q-1', body }, baseState({}), pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.Dbtr.Nm).toBe('16665551002');
      expect(message.CstmrCdtTrfInitn.GrpHdr.InitgPty.Nm).toBe('16665551002');
    });

    it('defaults RmtInf.Ustrd to "" when the quote carries no note (extended by analogy from pacs.008\'s documented fallback for the identical source field)', () => {
      const { note: _note, ...bodyWithoutNote } = quoteRequestBody;
      const message = buildPain001({ id: 'q-1', body: bodyWithoutNote }, baseState({}), pin);

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.RmtInf).toEqual({ Ustrd: '' });
    });
  });

  describe('resolvePain001Pin', () => {
    beforeEach(async () => {
      await initializeCacheClient();
    });

    it('generates a new pin when none is cached yet', async () => {
      const pin = await resolvePain001Pin('anchor-new', 'corr-1', baseState({}));
      expect(pin.msgId).toBeTruthy();
      expect(pin.creDtTm).toBeTruthy();
    });

    it('reuses the cached pin verbatim rather than regenerating (FSD §6.5.4)', async () => {
      const existing = { msgId: 'already-pinned', creDtTm: '2020-01-01T00:00:00.000Z' };
      const pin = await resolvePain001Pin('anchor-existing', 'corr-1', baseState({ pain001Pin: existing }));
      expect(pin).toEqual(existing);
    });
  });

  describe('buildPain013', () => {
    const pin = { msgId: 'msg-2', creDtTm: '2025-10-13T13:14:08.386Z' };
    const cachedState = (overrides: Partial<TransactionState> = {}): TransactionState =>
      baseState({ quote: quoteRequestBody, fxQuoteCallback: fxQuoteCallbackBody, ...overrides });

    it('maps the callback plus the cached quote request, including ChrgBr read from extensionList', () => {
      const message = buildPain013({ id: 'q-1', body: quoteCallbackBody }, cachedState(), pin);
      const request = message.CdtrPmtActvtnReq;

      // MsgId is always PPA-generated, never the extensionList's own GrpHdr.MsgId value (FSD §6.5.4).
      expect(request.GrpHdr).toMatchObject({ MsgId: 'msg-2', CreDtTm: '2025-10-13T13:14:08.386Z', NbOfTxs: 1 });
      expect(request.GrpHdr.InitgPty).toEqual(request.PmtInf.Dbtr);
      expect(request.PmtInf).toMatchObject({
        PmtInfId: '01K7EV9X2K4F8J90ZWMRHDNCZN',
        PmtMtd: 'TRA',
        ReqdExctnDt: { DtTm: '2025-10-13T13:14:08.386Z' },
        XpryDt: { DtTm: '2025-10-13T13:15:08.384Z' },
        DbtrAcct: { Nm: 'Display-Test' },
        DbtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: 'test-mwk-dfsp' } } },
      });
      expect(request.PmtInf.Dbtr.Nm).toBe('Firstname-Test Middlename-Test Lastname-Test');
      expect(request.PmtInf.CdtTrfTxInf).toMatchObject({
        PmtId: { EndToEndId: '01K7EV9TNQ1VKX84N0GSQH6MDD' },
        PmtTpInf: { CtgyPurp: { Prtry: 'TRANSFER CONSUMER' } },
        ChrgBr: 'CRED',
        CdtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: 'test-zmw-dfsp' } } },
        Purp: { Cd: 'MP2P' },
      });
      expect(request.PmtInf.CdtTrfTxInf.SplmtryData.Envlp.Doc).toEqual({
        PyeeRcvAmt: { Amt: { Amt: 1, Ccy: 'ZMW' } },
        PyeeFinSvcsPrvdrFee: { Amt: { Amt: 0, Ccy: 'ZMW' } },
        PyeeFinSvcsPrvdrComssn: { Amt: { Amt: 0, Ccy: 'ZMW' } },
      });
      expect(request.SplmtryData).toEqual({ Envlp: { Doc: { InitgPty: { Glctn: { Lat: '0', Long: '0' } } } } });
    });

    it('sends EqvtAmt with no XchgRateInf (the element does not exist on pain.013 - a rate sent there is silently stripped)', () => {
      const message = buildPain013({ id: 'q-1', body: quoteCallbackBody }, cachedState(), pin);

      expect(message.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.Amt).toEqual({
        InstdAmt: { Amt: { Amt: 60, Ccy: 'MWK' } },
        EqvtAmt: { Amt: { Amt: 1, Ccy: 'ZMW' }, CcyOfTrf: 'ZMW' },
      });
    });

    it('defaults ChrgBr to SLEV, degraded, when no extensionList key is present (FSD-owner-confirmed - the callback normally carries it)', () => {
      const envelope = { id: 'q-1', body: { ...quoteCallbackBody, extensionList: { extension: [] } } };
      const message = buildPain013(envelope, cachedState(), pin);

      expect(message.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.ChrgBr).toBe('SLEV');
    });

    it('uses payeeFspCommission when present, and defaults it to zero (schema-required) when absent', () => {
      const withCommission = { id: 'q-1', body: { ...quoteCallbackBody, payeeFspCommission: { currency: 'ZMW', amount: '2' } } };
      const present = buildPain013(withCommission, cachedState(), pin);
      const absent = buildPain013({ id: 'q-1', body: quoteCallbackBody }, cachedState(), pin);

      expect(present.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.SplmtryData.Envlp.Doc.PyeeFinSvcsPrvdrComssn).toEqual({
        Amt: { Amt: 2, Ccy: 'ZMW' },
      });
      expect(absent.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.SplmtryData.Envlp.Doc.PyeeFinSvcsPrvdrComssn).toEqual({
        Amt: { Amt: 0, Ccy: 'ZMW' },
      });
    });

    it("prefers the callback's own CdtrAgt extension key over the cached quote's payee fspId", () => {
      const extension = [
        ...quoteCallbackBody.extensionList.extension,
        { key: 'CdtTrfTxInf.CdtrAgt.FinInstnId.Othr.Id', value: 'callback-fsp' },
      ];
      const message = buildPain013({ id: 'q-1', body: { ...quoteCallbackBody, extensionList: { extension } } }, cachedState(), pin);

      expect(message.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.CdtrAgt).toEqual({ FinInstnId: { ClrSysMmbId: { MmbId: 'callback-fsp' } } });
    });

    it("falls back to PPA's own pinned CreDtTm for ReqdExctnDt when the callback carries no GrpHdr.CreDtTm extension key", () => {
      const extension = quoteCallbackBody.extensionList.extension.filter((entry) => entry.key !== 'GrpHdr.CreDtTm');
      const message = buildPain013({ id: 'q-1', body: { ...quoteCallbackBody, extensionList: { extension } } }, cachedState(), pin);

      expect(message.CdtrPmtActvtnReq.PmtInf.ReqdExctnDt).toEqual({ DtTm: '2025-10-13T13:14:08.386Z' });
    });

    it('degrades (empty identifiers, not invented ones) when no quote request was ever cached (R-32)', () => {
      const message = buildPain013({ id: 'q-1', body: quoteCallbackBody }, baseState({}), pin);

      expect(message.CdtrPmtActvtnReq.PmtInf.PmtInfId).toBe('');
      expect(message.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.PmtId.EndToEndId).toBe('');
      expect(message.CdtrPmtActvtnReq.PmtInf.Dbtr.Nm).toBe('');
    });
  });

  describe('resolvePain013Pin', () => {
    beforeEach(async () => {
      await initializeCacheClient();
    });

    it('generates a new pin when none is cached yet', async () => {
      const pin = await resolvePain013Pin('anchor-new-013', 'corr-1', baseState({}));
      expect(pin.msgId).toBeTruthy();
      expect(pin.creDtTm).toBeTruthy();
    });

    it('reuses the cached pin verbatim rather than regenerating, independently of pain001Pin', async () => {
      const existing = { msgId: 'already-pinned-013', creDtTm: '2020-01-01T00:00:00.000Z' };
      const pin = await resolvePain013Pin(
        'anchor-existing-013',
        'corr-1',
        baseState({ pain001Pin: { msgId: 'different', creDtTm: 'x' }, pain013Pin: existing }),
      );
      expect(pin).toEqual(existing);
    });
  });

  describe('buildPacs008', () => {
    // Decoded ILP packet content mirrors FSD §7's worked example - note initiatorType
    // BUSINESS here deliberately conflicts with the quote request's CONSUMER, exactly
    // as the FSD's own worked example does (its noted "the only place two sources conflict").
    const decodedIlp = {
      quoteId: '01K7EV9X2K4F8J90ZWMRHDNCZN',
      transactionId: '01K7EV9TNQ1VKX84N0GSQH6MDD',
      transactionType: { scenario: 'TRANSFER', initiator: 'PAYER', initiatorType: 'BUSINESS' },
      payee: { partyIdInfo: { partyIdType: 'MSISDN', partyIdentifier: '16665551001', fspId: 'test-zmw-dfsp' } },
      payer: { partyIdInfo: { partyIdType: 'MSISDN', partyIdentifier: '16665551002', fspId: 'test-mwk-dfsp' }, name: 'Display-Test' },
      expiration: '2025-10-13T13:15:08.384Z',
      amount: { amount: '1', currency: 'ZMW' },
    };

    const transferPrepareBody = {
      transferId: '01K7EV9TNQ1VKX84N0GSQH6MDD',
      payerFsp: 'test-mwk-dfsp',
      payeeFsp: 'test-zmw-dfsp',
      amount: { currency: 'ZMW', amount: '1' },
      ilpPacket: buildIlpPacket(decodedIlp),
      expiration: '2025-10-13T13:15:10.546Z',
    };

    const fullState = baseState({ quote: quoteRequestBody, quoteCallback: quoteCallbackBody, fxQuoteCallback: fxQuoteCallbackBody });

    it("maps the full field set against FSD §7's worked pacs.008 example", () => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const message = buildPacs008(envelope, fullState, { msgId: 'msg-3', creDtTm: '2025-10-13T13:14:10.612Z' });

      const tx = message.FIToFICstmrCdtTrf;
      expect(tx.GrpHdr).toEqual({ MsgId: 'msg-3', CreDtTm: '2025-10-13T13:14:10.612Z', NbOfTxs: 1, SttlmInf: { SttlmMtd: 'CLRG' } });
      expect(tx.CdtTrfTxInf.PmtId).toEqual({ InstrId: '01K7EV9TNQ1VKX84N0GSQH6MDD', EndToEndId: '01K7EV9TNQ1VKX84N0GSQH6MDD' });
      expect(tx.CdtTrfTxInf.IntrBkSttlmAmt).toEqual({ Amt: { Amt: 1, Ccy: 'ZMW' } });
      expect(tx.CdtTrfTxInf.InstdAmt).toEqual({ Amt: { Amt: 60, Ccy: 'MWK' } });
      expect(tx.CdtTrfTxInf.ChrgBr).toBe('CRED');
      expect(tx.CdtTrfTxInf.XchgRate).toBe('60');
      expect(tx.CdtTrfTxInf.ChrgsInf).toEqual({
        Amt: { Amt: 0, Ccy: 'ZMW' },
        Agt: { FinInstnId: { ClrSysMmbId: { MmbId: 'test-zmw-dfsp' } } },
      });
      expect(tx.CdtTrfTxInf.Dbtr).toEqual({
        Nm: 'Firstname-Test Middlename-Test Lastname-Test',
        Id: {
          PrvtId: {
            DtAndPlcOfBirth: { BirthDt: '1984-01-01', CityOfBirth: 'Unknown', CtryOfBirth: 'ZZ' },
            Othr: [{ Id: '16665551002', SchmeNm: { Prtry: 'MSISDN' } }],
          },
        },
        CtctDtls: { MobNb: '16665551002' },
      });
      expect(tx.CdtTrfTxInf.InitgPty).toEqual(tx.CdtTrfTxInf.Dbtr);
      expect(tx.CdtTrfTxInf.DbtrAcct).toEqual({ Id: { Othr: [{ Id: '16665551002', SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: 'Display-Test' });
      expect(tx.CdtTrfTxInf.DbtrAgt).toEqual({ FinInstnId: { ClrSysMmbId: { MmbId: 'test-mwk-dfsp' } } });
      expect(tx.CdtTrfTxInf.CdtrAgt).toEqual({ FinInstnId: { ClrSysMmbId: { MmbId: 'test-zmw-dfsp' } } });
      // Cdtr.Nm/CdtrAcct.Nm degrade to the payee MSISDN (Open Item #4) - a deliberate divergence from
      // FSD §7's own sample value ("Chikondi Banda"), which comes from a source this pipeline doesn't consume.
      expect(tx.CdtTrfTxInf.Cdtr.Nm).toBe('16665551001');
      expect(tx.CdtTrfTxInf.CdtrAcct).toEqual({ Id: { Othr: [{ Id: '16665551001', SchmeNm: { Prtry: 'MSISDN' } }] }, Nm: '16665551001' });
      expect(tx.CdtTrfTxInf.Cdtr.Id.PrvtId.DtAndPlcOfBirth).toEqual({ BirthDt: '1900-01-01', CityOfBirth: 'Unknown', CtryOfBirth: 'ZZ' });
      // Purp.Cd resolves from the quote request's authoritative CONSUMER, not the ILP packet's advisory BUSINESS.
      expect(tx.CdtTrfTxInf.Purp).toEqual({ Cd: 'MP2P' });
      expect(tx.RgltryRptg).toEqual({ Dtls: { Tp: 'BALANCE OF PAYMENTS', Cd: '100' } });
      expect(tx.RmtInf).toEqual({ Ustrd: 'test' });
      expect(tx.SplmtryData.Envlp.Doc).toEqual({ Xprtn: '2025-10-13T13:15:10.546Z', InitgPty: { Glctn: { Lat: '0', Long: '0' } } });
    });

    it('degrades gracefully when the ilpPacket is missing or undecodable - no transactionId, party identity still from the cached quote', () => {
      const envelope = { id: 'transfer-1', body: { ...transferPrepareBody, ilpPacket: 'not-a-real-packet' } };
      const message = buildPacs008(envelope, fullState, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.PmtId).toEqual({ InstrId: 'transfer-1', EndToEndId: '' });
      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.Cdtr.Nm).toBe('16665551001');
    });

    it("takes party identifiers from the cached (MLA-tokenized) quote, not the raw ILP packet, so pacs.008's accounts match pain.001's", () => {
      const tokenizedQuote = {
        ...quoteRequestBody,
        payer: { ...quoteRequestBody.payer, partyIdInfo: { ...quoteRequestBody.payer.partyIdInfo, partyIdentifier: 'tkn_payer' } },
        payee: { partyIdInfo: { ...quoteRequestBody.payee.partyIdInfo, partyIdentifier: 'tkn_payee' } },
      };
      const state = baseState({ quote: tokenizedQuote, quoteCallback: quoteCallbackBody, fxQuoteCallback: fxQuoteCallbackBody });
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const tx = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' }).FIToFICstmrCdtTrf.CdtTrfTxInf;
      const pain001 = buildPain001({ id: 'q-1', body: tokenizedQuote }, state, { msgId: 'msg-1', creDtTm: 'ts' }).CstmrCdtTrfInitn.PmtInf;

      expect(tx.Dbtr.Id.PrvtId.Othr).toEqual([{ Id: 'tkn_payer', SchmeNm: { Prtry: 'MSISDN' } }]);
      expect(tx.DbtrAcct.Id).toEqual(pain001.DbtrAcct.Id);
      expect(tx.Cdtr.Id.PrvtId.Othr).toEqual([{ Id: 'tkn_payee', SchmeNm: { Prtry: 'MSISDN' } }]);
      expect(tx.CdtrAcct.Id).toEqual(pain001.CdtTrfTxInf.CdtrAcct.Id);
      expect(JSON.stringify(tx)).not.toContain('16665551001');
      expect(JSON.stringify(tx)).not.toContain('16665551002');
    });

    it('falls back to the raw ILP identifiers, and counts it, when the cached quote has no party identifiers', async () => {
      const before = (await pacs008RawPartyIdCounter.get()).values.reduce((n, v) => n + v.value, 0);
      const state = baseState({ quoteCallback: quoteCallbackBody });
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const tx = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' }).FIToFICstmrCdtTrf.CdtTrfTxInf;
      const after = (await pacs008RawPartyIdCounter.get()).values.reduce((n, v) => n + v.value, 0);

      expect(tx.Dbtr.Id.PrvtId.Othr[0]?.Id).toBe('16665551002');
      expect(tx.Cdtr.Id.PrvtId.Othr[0]?.Id).toBe('16665551001');
      expect(after - before).toBe(2);
    });

    it('omits InstdAmt/XchgRate (domestic-currency case) when no FX-quote callback is cached', () => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const state = baseState({ quote: quoteRequestBody, quoteCallback: quoteCallbackBody });
      const message = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.InstdAmt).toBeUndefined();
      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.XchgRate).toBeUndefined();
    });

    // Regression coverage for a real gap found via samples/mla-to-ppa-event-envelopes.md's five
    // real DRPP captures: none carries an extensionList or a `note`, and all five have
    // initiatorType BUSINESS - every one dead-lettered on SttlmInf/ChrgBr/RmtInf/Purp before the
    // fixes below (markdowns/03_pacs008_mapping.md's already-documented fallbacks/mapping).
    it('falls back to CLRG/SLEV/"" (markdowns/03_pacs008_mapping.md) rather than omitting SttlmInf/ChrgBr/RmtInf when the quote callback carries no extensionList and the quote request carries no note', () => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const { extensionList: _extensionList, ...calloutWithoutExtensions } = quoteCallbackBody;
      const { note: _note, ...requestWithoutNote } = quoteRequestBody;
      const state = baseState({
        quote: requestWithoutNote,
        quoteCallback: calloutWithoutExtensions,
        fxQuoteCallback: fxQuoteCallbackBody,
      });
      const message = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' });

      const tx = message.FIToFICstmrCdtTrf;
      expect(tx.GrpHdr.SttlmInf).toEqual({ SttlmMtd: 'CLRG' });
      expect(tx.CdtTrfTxInf.ChrgBr).toBe('SLEV');
      expect(tx.RmtInf).toEqual({ Ustrd: '' });
    });

    it('resolves Purp.Cd to MP2B for a real-world TRANSFER/BUSINESS quote (markdowns/03_pacs008_mapping.md), not just the golden-path TRANSFER/CONSUMER case', () => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const state = baseState({
        quote: { ...quoteRequestBody, transactionType: { scenario: 'TRANSFER', initiator: 'PAYER', initiatorType: 'BUSINESS' } },
        quoteCallback: quoteCallbackBody,
        fxQuoteCallback: fxQuoteCallbackBody,
      });
      const message = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.Purp).toEqual({ Cd: 'MP2B' });
    });

    it.each([
      ['WITHDRAWAL', 'BUSINESS', 'MWTH'],
      ['WITHDRAWAL', 'CONSUMER', 'MWTH'],
      ['PAYMENT', 'BUSINESS', 'MPAY'],
      ['PAYMENT', 'CONSUMER', 'MPAY'],
      ['REFUND', 'BUSINESS', 'MREF'],
      ['REFUND', 'CONSUMER', 'MREF'],
      ['DEPOSIT', 'BUSINESS', 'MDEP'],
      ['DEPOSIT', 'CONSUMER', 'MDEP'],
    ])('resolves Purp.Cd for scenario=%s initiatorType=%s to the CCH-local code %s', (scenario, initiatorType, expectedCd) => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const state = baseState({
        quote: { ...quoteRequestBody, transactionType: { scenario, initiator: 'PAYER', initiatorType } },
        quoteCallback: quoteCallbackBody,
        fxQuoteCallback: fxQuoteCallbackBody,
      });
      const message = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.Purp).toEqual({ Cd: expectedCd });
    });

    it('leaves Purp unset for a scenario with no confirmed mapping rather than guessing', () => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const state = baseState({
        quote: { ...quoteRequestBody, transactionType: { scenario: 'UNKNOWN', initiator: 'PAYER', initiatorType: 'BUSINESS' } },
        quoteCallback: quoteCallbackBody,
        fxQuoteCallback: fxQuoteCallbackBody,
      });
      const message = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.Purp).toBeUndefined();
    });

    it("falls back to payer.name for Dbtr.Nm/InitgPty when personalInfo.complexName can't be decomposed into name parts (D10, markdowns/03_pacs008_mapping.md) - real DRPP captures send it as one opaque PII-tokenized string", () => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const state = baseState({
        quote: { ...quoteRequestBody, payer: { ...quoteRequestBody.payer, personalInfo: { complexName: 'tkn_opaque_payer_name' } } },
        quoteCallback: quoteCallbackBody,
        fxQuoteCallback: fxQuoteCallbackBody,
      });
      const message = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.Dbtr.Nm).toBe('Display-Test');
      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.InitgPty.Nm).toBe('Display-Test');
    });

    // Regression coverage for a real gap found via samples/mla-to-ppa-event-envelopes.md's
    // Transaction 5, documented there as "a real, naturally-occurring variant, not an injected
    // fault": the payer carries only partyIdInfo, no personalInfo and no name at all - both D10
    // sources genuinely absent, not just undecomposable, mirroring the payee's own already-
    // confirmed MSISDN degrade (FSD Open Item #4, resolveCreditorName) but on the payer side.
    it('degrades Dbtr.Nm/InitgPty to the payer MSISDN when the quote has neither personalInfo.complexName nor payer.name', () => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const { name: _name, ...payerWithoutName } = quoteRequestBody.payer;
      const state = baseState({
        quote: { ...quoteRequestBody, payer: { ...payerWithoutName, personalInfo: undefined } },
        quoteCallback: quoteCallbackBody,
        fxQuoteCallback: fxQuoteCallbackBody,
      });
      const message = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.Dbtr.Nm).toBe('16665551002');
      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.InitgPty.Nm).toBe('16665551002');
    });
  });

  describe('resolvePacs008Pin', () => {
    beforeEach(async () => {
      await initializeCacheClient();
    });

    it('generates a new pin when none is cached yet', async () => {
      const pin = await resolvePacs008Pin('anchor-new-008', 'corr-1', baseState({}));
      expect(pin.msgId).toBeTruthy();
    });

    it('reuses the cached pin verbatim rather than regenerating', async () => {
      const existing = { msgId: 'already-pinned-008', creDtTm: '2020-01-01T00:00:00.000Z' };
      const pin = await resolvePacs008Pin('anchor-existing-008', 'corr-1', baseState({ pacs008Pin: existing }));
      expect(pin).toEqual(existing);
    });
  });

  describe('buildPacs002', () => {
    const sentIds = { instrId: '01K7EV9TNQ1VKX84N0GSQH6MDD', endToEndId: '01K7EV9TNQ1VKX84N0GSQH6MDD' };

    it("maps the full field set against FSD §7's worked pacs.002 example (COMMITTED)", () => {
      const envelope = {
        id: '01K7EV9TNQ1VKX84N0GSQH6MDD',
        body: { transferState: 'COMMITTED', completedTimestamp: '2025-10-13T13:14:11.252Z' },
        'fspiop-source': 'test-zmw-dfsp',
        'fspiop-destination': 'test-mwk-dfsp',
      };
      const state = baseState({ quoteCallback: quoteCallbackBody, pacs008SentIds: sentIds });
      const message = buildPacs002(envelope, state, { msgId: 'msg-4', creDtTm: '2025-10-13T13:14:11.258Z' });

      const tx = message.FIToFIPmtSts.TxInfAndSts;
      expect(message.FIToFIPmtSts.GrpHdr).toEqual({ MsgId: 'msg-4', CreDtTm: '2025-10-13T13:14:11.258Z' });
      expect(tx.OrgnlInstrId).toBe('01K7EV9TNQ1VKX84N0GSQH6MDD');
      expect(tx.OrgnlEndToEndId).toBe('01K7EV9TNQ1VKX84N0GSQH6MDD');
      expect(tx.TxSts).toBe('ACSC');
      expect(tx.ChrgsInf).toEqual([{ Amt: { Amt: 0, Ccy: 'ZMW' }, Agt: { FinInstnId: { ClrSysMmbId: { MmbId: 'test-zmw-dfsp' } } } }]);
      expect(tx.AccptncDtTm).toBe('2025-10-13T13:14:11.252Z');
      // Direction reverses relative to pacs.008 - the instructing agent is the payee DFSP on the fulfil.
      expect(tx.InstgAgt).toEqual({ FinInstnId: { ClrSysMmbId: { MmbId: 'test-zmw-dfsp' } } });
      expect(tx.InstdAgt).toEqual({ FinInstnId: { ClrSysMmbId: { MmbId: 'test-mwk-dfsp' } } });
    });

    it.each([
      ['COMMITTED', 'ACSC'],
      ['ABORTED', 'RJCT'],
      ['RESERVED', 'ACSP'],
    ])('translates transferState %s to TxSts %s', (transferState, expected) => {
      const envelope = { id: 'transfer-1', body: { transferState }, 'fspiop-source': 'fsp-a', 'fspiop-destination': 'fsp-b' };
      const message = buildPacs002(envelope, baseState({}), { msgId: 'msg-4', creDtTm: 'ts' });

      expect(message.FIToFIPmtSts.TxInfAndSts.TxSts).toBe(expected);
    });

    // Regression coverage for a real gap found via samples/mla-to-ppa-event-envelopes.md's real DRPP
    // captures: the TRANSFER callback body there is the ISO-egress shape ({GrpHdr, TxInfAndSts}) -
    // the same wire duality classification.service.ts's extractDirectAnchor already documented for
    // FXTRANSFER's callback, turns out TRANSFER carries it too - not the FSPIOP-native
    // transferState/completedTimestamp shape the golden-path fixture uses.
    it('reads TxSts/AccptncDtTm from the ISO-egress shape (TxInfAndSts.TxSts/PrcgDt.DtTm) when the body carries no FSPIOP-native transferState/completedTimestamp', () => {
      const envelope = {
        id: 'transfer-1',
        body: { GrpHdr: { MsgId: 'x', CreDtTm: 'y' }, TxInfAndSts: { TxSts: 'COMM', PrcgDt: { DtTm: '2026-08-11T15:11:09.654Z' } } },
        'fspiop-source': 'fsp-a',
        'fspiop-destination': 'fsp-b',
      };
      const message = buildPacs002(envelope, baseState({}), { msgId: 'msg-4', creDtTm: 'ts' });

      expect(message.FIToFIPmtSts.TxInfAndSts.TxSts).toBe('ACSC');
      expect(message.FIToFIPmtSts.TxInfAndSts.AccptncDtTm).toBe('2026-08-11T15:11:09.654Z');
    });

    it('omits TxSts (does not guess) for an unrecognised transferState', () => {
      const envelope = {
        id: 'transfer-1',
        body: { transferState: 'SOMETHING_NEW' },
        'fspiop-source': 'fsp-a',
        'fspiop-destination': 'fsp-b',
      };
      const message = buildPacs002(envelope, baseState({}), { msgId: 'msg-4', creDtTm: 'ts' });

      expect(message.FIToFIPmtSts.TxInfAndSts.TxSts).toBeUndefined();
    });

    it('handles an error callback: TxSts RJCT, ChrgsInf [], no AccptncDtTm', () => {
      const envelope = {
        id: 'transfer-1',
        body: { transferState: 'COMMITTED' }, // present but must be ignored - error takes precedence
        'fspiop-source': 'fsp-a',
        'fspiop-destination': 'fsp-b',
        error: { code: '5000', description: 'Generic server error' },
      };
      const state = baseState({ quoteCallback: quoteCallbackBody });
      const message = buildPacs002(envelope, state, { msgId: 'msg-4', creDtTm: 'ts' });

      const tx = message.FIToFIPmtSts.TxInfAndSts;
      expect(tx.TxSts).toBe('RJCT');
      expect(tx.ChrgsInf).toEqual([]);
      expect(tx.AccptncDtTm).toBeUndefined();
    });

    it('resolves OrgnlInstrId/OrgnlEndToEndId as empty when no pacs008SentIds is cached (US-PPA-10 write not wired yet)', () => {
      const envelope = { id: 'transfer-1', body: { transferState: 'COMMITTED' }, 'fspiop-source': 'fsp-a', 'fspiop-destination': 'fsp-b' };
      const message = buildPacs002(envelope, baseState({}), { msgId: 'msg-4', creDtTm: 'ts' });

      expect(message.FIToFIPmtSts.TxInfAndSts.OrgnlInstrId).toBe('');
      expect(message.FIToFIPmtSts.TxInfAndSts.OrgnlEndToEndId).toBe('');
    });
  });

  describe('resolvePacs002Pin', () => {
    beforeEach(async () => {
      await initializeCacheClient();
    });

    it('generates a new pin when none is cached yet', async () => {
      const pin = await resolvePacs002Pin('anchor-new-002', 'corr-1', baseState({}));
      expect(pin.msgId).toBeTruthy();
    });

    it('reuses the cached pin verbatim rather than regenerating', async () => {
      const existing = { msgId: 'already-pinned-002', creDtTm: '2020-01-01T00:00:00.000Z' };
      const pin = await resolvePacs002Pin('anchor-existing-002', 'corr-1', baseState({ pacs002Pin: existing }));
      expect(pin).toEqual(existing);
    });

    it('prefers the inbound callback envelope body.GrpHdr.CreDtTm over new Date() when present (keeps downstream time-window rules accurate during UAT replay)', async () => {
      const envelope = {
        msgType: 'callback',
        eventType: 'TRANSFER',
        id: 'any-transfer-id',
        correlationId: 'corr-cre-dt-tm',
        'fspiop-source': 'any',
        body: { GrpHdr: { CreDtTm: '2026-11-10T06:00:06.557Z' } },
        timestamp: '2026-11-11T10:22:01.654Z',
      } as unknown as Parameters<typeof resolvePacs002Pin>[3];
      const pin = await resolvePacs002Pin('anchor-authored-002', 'corr-cre-dt-tm', baseState({}), envelope);
      expect(pin.creDtTm).toBe('2026-11-10T06:00:06.557Z');
    });

    it('falls back to new Date() when the envelope has no body.GrpHdr.CreDtTm (preserves current behaviour for unusual callback shapes)', async () => {
      const envelope = {
        msgType: 'callback',
        eventType: 'TRANSFER',
        id: 'any-transfer-id',
        correlationId: 'corr-no-cre-dt-tm',
        'fspiop-source': 'any',
        body: {},
        timestamp: '2026-11-11T10:22:01.654Z',
      } as unknown as Parameters<typeof resolvePacs002Pin>[3];
      const before = Date.now();
      const pin = await resolvePacs002Pin('anchor-fallback-002', 'corr-no-cre-dt-tm', baseState({}), envelope);
      const pinned = Date.parse(pin.creDtTm);
      expect(pinned).toBeGreaterThanOrEqual(before);
    });
  });
});
