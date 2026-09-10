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
      { key: 'CdtTrfTxInf.ChrgBr', value: 'CRED' },
      { key: 'GrpHdr.SttlmInf.SttlmMtd', value: 'CLRG' },
    ],
  },
};

describe('translation.service', () => {
  describe('buildPain001', () => {
    it('maps the AC-named fields from a quote request with no cached FX quote', () => {
      const envelope = { id: '01K7EV9X2K4F8J90ZWMRHDNCZN', body: quoteRequestBody };
      const message = buildPain001(envelope, baseState({}), { msgId: 'msg-1', creDtTm: '2025-10-13T13:14:07.827Z' });

      expect(message.TxTp).toBe('pain.001.001.11');
      expect(message.CstmrCdtTrfInitn.GrpHdr).toMatchObject({ MsgId: 'msg-1', CreDtTm: '2025-10-13T13:14:07.827Z' });
      expect(message.CstmrCdtTrfInitn.GrpHdr.InitgPty).toEqual({
        Nm: 'Firstname-Test Middlename-Test Lastname-Test',
        Id: { PrvtId: { DtAndPlcOfBirth: { BirthDt: '1984-01-01' } } },
      });
      expect(message.CstmrCdtTrfInitn.PmtInf.Dbtr).toEqual(message.CstmrCdtTrfInitn.GrpHdr.InitgPty);
      expect(message.CstmrCdtTrfInitn.PmtInf.PmtInfId).toBe('01K7EV9X2K4F8J90ZWMRHDNCZN');
      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.PmtId).toEqual({ EndToEndId: '01K7EV9TNQ1VKX84N0GSQH6MDD' });
      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Amt.InstdAmt).toEqual({ Amt: { Amt: 1, Ccy: 'ZMW' } });
      // No cached FX-quote callback - EqvtAmt is absent, not a degraded/zeroed value (expected per FSD Assumptions).
      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Amt.EqvtAmt).toBeUndefined();
    });

    it('degrades Cdtr.Nm to the payee MSISDN (FSD Open Item #4)', () => {
      const envelope = { id: 'q-1', body: quoteRequestBody };
      const message = buildPain001(envelope, baseState({}), { msgId: 'msg-1', creDtTm: 'ts' });

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Cdtr).toEqual({ Nm: '16665551001' });
    });

    it('populates EqvtAmt from the cached FXQUOTE callback (agreed rate), not the request', () => {
      const envelope = { id: 'q-1', body: quoteRequestBody };
      const state = baseState({ fxQuoteCallback: fxQuoteCallbackBody });
      const message = buildPain001(envelope, state, { msgId: 'msg-1', creDtTm: 'ts' });

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Amt.EqvtAmt).toEqual({
        Amt: { Amt: 60, Ccy: 'MWK' },
        CcyOfTrf: 'ZMW',
        XchgRateInf: { UnitCcy: 'ZMW', XchgRate: 60 },
      });
    });

    it('omits EqvtAmt (degraded) when determiningTransferId is present but no FX-quote callback is cached', () => {
      const envelope = { id: 'q-1', body: { ...quoteRequestBody, determiningTransferId: quoteRequestBody.transactionId } };
      const message = buildPain001(envelope, baseState({}), { msgId: 'msg-1', creDtTm: 'ts' });

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Amt.EqvtAmt).toBeUndefined();
    });

    it('omits EqvtAmt when only the FXQUOTE request (no agreed amount yet) is cached', () => {
      const envelope = { id: 'q-1', body: quoteRequestBody };
      const state = baseState({
        fxQuote: { conversionTerms: { sourceAmount: { currency: 'MWK', amount: '60' }, targetAmount: { currency: 'ZMW' } } },
      });
      const message = buildPain001(envelope, state, { msgId: 'msg-1', creDtTm: 'ts' });

      expect(message.CstmrCdtTrfInitn.PmtInf.CdtTrfTxInf.Amt.EqvtAmt).toBeUndefined();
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
    it('maps the AC-named fields from a quote callback, including ChrgBr read from extensionList', () => {
      const envelope = { id: 'q-1', body: quoteCallbackBody };
      const message = buildPain013(envelope, { msgId: 'msg-2', creDtTm: '2025-10-13T13:14:08.386Z' });

      expect(message.TxTp).toBe('pain.013.001.09');
      // MsgId is always PPA-generated, never the extensionList's own GrpHdr.MsgId value (FSD §6.5.4).
      expect(message.CdtrPmtActvtnReq.GrpHdr).toEqual({ MsgId: 'msg-2', CreDtTm: '2025-10-13T13:14:08.386Z' });
      expect(message.CdtrPmtActvtnReq.PmtInf.XpryDt).toEqual({ DtTm: '2025-10-13T13:15:08.384Z' });
      expect(message.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.ChrgBr).toBe('CRED');
      expect(message.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.SplmtryData.Envlp.Doc).toEqual({
        PyeeRcvAmt: { Amt: { Amt: 1, Ccy: 'ZMW' } },
        PyeeFinSvcsPrvdrFee: { Amt: { Amt: 0, Ccy: 'ZMW' } },
      });
    });

    it('omits ChrgBr (not a guessed default) when no extensionList key is present', () => {
      const envelope = { id: 'q-1', body: { ...quoteCallbackBody, extensionList: { extension: [] } } };
      const message = buildPain013(envelope, { msgId: 'msg-2', creDtTm: 'ts' });

      expect(message.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.ChrgBr).toBeUndefined();
    });

    it('includes PyeeFinSvcsPrvdrComssn only when payeeFspCommission is present on the callback', () => {
      const envelope = { id: 'q-1', body: { ...quoteCallbackBody, payeeFspCommission: { currency: 'ZMW', amount: '2' } } };
      const message = buildPain013(envelope, { msgId: 'msg-2', creDtTm: 'ts' });

      expect(message.CdtrPmtActvtnReq.PmtInf.CdtTrfTxInf.SplmtryData.Envlp.Doc.PyeeFinSvcsPrvdrComssn).toEqual({
        Amt: { Amt: 2, Ccy: 'ZMW' },
      });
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

    it('degrades gracefully when the ilpPacket is missing or undecodable - no transactionId/payee identity, still returns a message', () => {
      const envelope = { id: 'transfer-1', body: { ...transferPrepareBody, ilpPacket: 'not-a-real-packet' } };
      const message = buildPacs008(envelope, fullState, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.PmtId).toEqual({ InstrId: 'transfer-1', EndToEndId: '' });
      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.Cdtr.Nm).toBe('');
    });

    it('omits InstdAmt/XchgRate (domestic-currency case) when no FX-quote callback is cached', () => {
      const envelope = { id: '01K7EV9TNQ1VKX84N0GSQH6MDD', body: transferPrepareBody };
      const state = baseState({ quote: quoteRequestBody, quoteCallback: quoteCallbackBody });
      const message = buildPacs008(envelope, state, { msgId: 'msg-3', creDtTm: 'ts' });

      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.InstdAmt).toBeUndefined();
      expect(message.FIToFICstmrCdtTrf.CdtTrfTxInf.XchgRate).toBeUndefined();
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
  });
});
