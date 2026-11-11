/**
 * Shared shapes for the two quote-stage messages (pain.001 / pain.013) -
 * both carry the same party/account/agent blocks (the FSD's field-mapping
 * reference: "both messages carry the same party and account blocks").
 */
interface IsoAgent {
  FinInstnId: { ClrSysMmbId: { MmbId: string } };
}
interface IsoAmount {
  Amt: { Amt: number; Ccy: string };
}

/**
 * `MrchntClssfctnCd`/name parts are optional here, not because Tazama's
 * schema allows that (it doesn't) but because a quote may genuinely not
 * carry them and the FSD gives no default for that case yet - omitted
 * rather than guessed, so local validation dead-letters visibly instead of
 * silently sending an invented value (see README's "Complete the pain.001 /
 * pain.013 Field Mapping" open questions).
 */
interface QuoteNameParts {
  /** `BLANK` when the source carries no first/middle/last name (FSD-owner-confirmed default). */
  FrstNm: string;
  MddlNm: string;
  LastNm: string;
  /** `BLANK` when the quote's payee carries no `merchantClassificationCode` - no rule confirmed yet (README open question). */
  MrchntClssfctnCd: string;
}

/**
 * pain.001.001.11 output (US-PPA-08, FSD §6.5's mapping table). Shaped to
 * Tazama's real pain.001 interface and mapped field-for-field against the
 * FSD's field-mapping reference (every schema-required leaf either has a
 * source, an FSD-owner-confirmed default, or a documented constant.
 */
export interface Pain001Message {
  TxTp: 'pain.001.001.11';
  CstmrCdtTrfInitn: {
    GrpHdr: {
      /** ULID, pinned at first assembly and reused verbatim on retry (FSD §6.5.4). */
      MsgId: string;
      CreDtTm: string;
      // eslint-disable-next-line @typescript-eslint/no-magic-numbers -- a type-level literal (always exactly 1), not a runtime magic number
      NbOfTxs: 1;
      /** Mirror of `PmtInf.Dbtr` while the initiator is the payer. */
      InitgPty: Pacs008Party;
    };
    PmtInf: {
      /** quoteId (not `PmtId` - pain.001 has no `InstrId`, R-20). */
      PmtInfId: string;
      PmtMtd: 'TRA';
      ReqdAdvcTp: { DbtAdvc: { Cd: 'ADWD'; Prtry: 'Advice with transaction details' } };
      /** Date part / full timestamp of the quote's `expiration`. */
      ReqdExctnDt: { Dt: string; DtTm: string };
      Dbtr: Pacs008Party;
      DbtrAcct: Pacs008Account;
      DbtrAgt: IsoAgent;
      CdtTrfTxInf: {
        PmtId: {
          /** transactionId. No `InstrId` on this message (R-20) - `PmtId` here carries `EndToEndId` only. */
          EndToEndId: string;
        };
        /** `scenario initiatorType`, e.g. `TRANSFER CONSUMER`. */
        PmtTpInf: { CtgyPurp: { Prtry: string } };
        Amt: {
          /** FX source amount when an agreed FX quote is cached, else the request's own `amount`. */
          InstdAmt: IsoAmount;
          /** Present only when a cached FX-quote callback exists - see README's open question on quotes with no FX leg. */
          EqvtAmt?: {
            Amt: { Amt: number; Ccy: string };
            CcyOfTrf: string;
            XchgRateInf?: { UnitCcy: string; XchgRate: number };
          };
        };
        /** Always `SLEV` - the payee's own charge-bearer value only exists on the callback, never on the request (FSD-owner-confirmed). */
        ChrgBr: string;
        CdtrAgt: IsoAgent;
        Cdtr: Pacs008Party;
        CdtrAcct: Pacs008Account;
        Purp?: { Cd?: string; Prtry?: string };
        RgltryRptg: { Dtls: { Tp: 'BALANCE OF PAYMENTS'; Cd: '100' } };
        /** The quote request's own `note`, or `""` when absent - extended by analogy from pacs.008's documented fallback for the identical source field (01_pain001_mapping.md doesn't itself state a Rule). */
        RmtInf: { Ustrd: string };
        SplmtryData: {
          Envlp: {
            Doc: {
              Dbtr: QuoteNameParts;
              Cdtr: QuoteNameParts;
              DbtrFinSvcsPrvdrFees: { Ccy: string; Amt: number };
              Xprtn?: string;
            };
          };
        };
      };
    };
    SplmtryData: {
      Envlp: {
        Doc: {
          InitgPty: {
            InitrTp?: string;
            /** Sentinel `{Lat:"0", Long:"0"}` per FSD §6.5.1 - no real geolocation source exists. */
            Glctn: { Lat: '0'; Long: '0' };
          };
        };
      };
    };
  };
}

/**
 * pacs.008.001.10 output (US-PPA-10, FSD §6.5's mapping table). Unlike
 * pain.001/pain.013 above, this one has a full worked JSON sample in FSD §7
 * verified against Tazama's real interface - so this shape mirrors that
 * sample field-for-field, not just the AC's own summary list. Still not
 * every schema-required field (e.g. `PmtTpInf`), but closer to complete
 * than the other two messages.
 */
export interface Pacs008Message {
  TxTp: 'pacs.008.001.10';
  FIToFICstmrCdtTrf: {
    GrpHdr: {
      /** ULID, pinned at first assembly and reused verbatim on retry (FSD §6.5.4). */
      MsgId: string;
      CreDtTm: string;
      // eslint-disable-next-line @typescript-eslint/no-magic-numbers -- a type-level literal (always exactly 1, FSD §6.5's AC), not a runtime magic number
      NbOfTxs: 1;
      /** From the cached Quote callback's `ext[GrpHdr.SttlmInf.SttlmMtd]`, or `"CLRG"` (markdowns/03_pacs008_mapping.md's documented fallback) when the callback carries no extensionList at all. */
      SttlmInf: { SttlmMtd: string };
    };
    CdtTrfTxInf: {
      /** `transferId` (InstrId) / decoded ILP `transactionId` (EndToEndId). */
      PmtId: { InstrId: string; EndToEndId: string };
      /** The transfer's own settlement amount (payee/target currency). */
      IntrBkSttlmAmt: { Amt: { Amt: number; Ccy: string } };
      /** Cached FX quote's `sourceAmount` (payer currency) - absent (whole `InstdAmt` omitted) for a domestic-currency transfer, same reasoning as pain.001's `EqvtAmt`. */
      InstdAmt?: { Amt: { Amt: number; Ccy: string } };
      /** From the cached Quote callback's `ext[CdtTrfTxInf.ChrgBr]`, or `"SLEV"` (markdowns/03_pacs008_mapping.md's documented fallback) when the callback carries no extensionList at all. */
      ChrgBr: string;
      /** Derived `sourceAmount ÷ IntrBkSttlmAmt`, as a string per Tazama's real interface (§7's sample: `"60"`, not `60`). */
      XchgRate?: string;
      ChrgsInf?: { Amt: { Amt: number; Ccy: string }; Agt: { FinInstnId: { ClrSysMmbId: { MmbId: string } } } };
      InitgPty: Pacs008Party;
      Dbtr: Pacs008Party;
      DbtrAcct: Pacs008Account;
      DbtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: string } } };
      CdtrAgt: { FinInstnId: { ClrSysMmbId: { MmbId: string } } };
      Cdtr: Pacs008Party;
      CdtrAcct: Pacs008Account;
      /** Quote request's `transactionType`, authoritative over the decoded ILP packet's own advisory copy (FSD §7 - any discrepancy is logged, not silently resolved). */
      Purp?: { Cd?: string; Prtry?: string };
    };
    /** Constant per FSD §6.5.1 - not derived from any event field. */
    RgltryRptg: { Dtls: { Tp: 'BALANCE OF PAYMENTS'; Cd: '100' } };
    /** The quote request's own `note`, or `""` (markdowns/03_pacs008_mapping.md's documented fallback) when absent - schema-required, so never omitted outright. */
    RmtInf: { Ustrd: string };
    SplmtryData: {
      Envlp: {
        Doc: {
          Xprtn?: string;
          /** Sentinel `{Lat:"0", Long:"0"}` per FSD §6.5.1 - not a real geolocation source exists. */
          InitgPty: { Glctn: { Lat: '0'; Long: '0' } };
        };
      };
    };
  };
}

interface Pacs008Party {
  Nm: string;
  /**
   * `BirthDt`/`CityOfBirth`/`CtryOfBirth` are all schema-required on this
   * message (unlike pain.001, where birth data is optional). Payee birth
   * data has no source anywhere in Mojaloop - FSD's stated sentinel
   * (`1900-01-01`/`Unknown`/`ZZ`) is used for `Cdtr` for that reason; payer
   * birth data comes from the cached quote request when available, falling
   * back to the same sentinel otherwise (no cached quote is itself a
   * degraded case, flagged, not a silent default).
   */
  Id: {
    PrvtId: {
      DtAndPlcOfBirth: { BirthDt: string; CityOfBirth: string; CtryOfBirth: string };
      Othr: [{ Id: string; SchmeNm: { Prtry: 'MSISDN' } }];
    };
  };
  CtctDtls: { MobNb: string };
}

interface Pacs008Account {
  Id: { Othr: [{ Id: string; SchmeNm: { Prtry: 'MSISDN' } }] };
  Nm: string;
}

/**
 * pain.013.001.09 output (US-PPA-09, FSD §6.5's mapping table) - same
 * shared blocks as `Pain001Message`, built from the quote callback plus the
 * cached quote request. Differences from pain.001 (per the FSD's field-
 * mapping reference): `XpryDt` (required here only), `ReqdExctnDt` carries
 * `DtTm` only, no `RmtInf`, no `XchgRateInf` (stripped silently if sent),
 * payee-side amounts in `SplmtryData`, no `InitrTp`.
 */
export interface Pain013Message {
  TxTp: 'pain.013.001.09';
  CdtrPmtActvtnReq: {
    GrpHdr: {
      /** ULID, PPA-generated - never copied from the callback's `extensionList`, even when present (deliberate deviation from the Mojaloop reference mapping). */
      MsgId: string;
      CreDtTm: string;
      // eslint-disable-next-line @typescript-eslint/no-magic-numbers -- a type-level literal (always exactly 1), not a runtime magic number
      NbOfTxs: 1;
      InitgPty: Pacs008Party;
    };
    PmtInf: {
      /** The cached quote request's `quoteId` - same value as on the pain.001. */
      PmtInfId: string;
      PmtMtd: 'TRA';
      ReqdAdvcTp: { DbtAdvc: { Cd: 'ADWD'; Prtry: 'Advice with transaction details' } };
      /** Callback `extensionList[GrpHdr.CreDtTm]`, else PPA's own pinned `CreDtTm`. */
      ReqdExctnDt: { DtTm: string };
      /** Quote `expiration`. */
      XpryDt: { DtTm: string };
      Dbtr: Pacs008Party;
      DbtrAcct: Pacs008Account;
      DbtrAgt: IsoAgent;
      CdtTrfTxInf: {
        PmtId: { EndToEndId: string };
        PmtTpInf: { CtgyPurp: { Prtry: string } };
        Amt: {
          InstdAmt: IsoAmount;
          /** No `XchgRateInf` on pain.013 - the element doesn't exist here, a rate sent is silently stripped. */
          EqvtAmt?: { Amt: { Amt: number; Ccy: string }; CcyOfTrf: string };
        };
        /** The callback's own `CdtTrfTxInf.ChrgBr` extension key, or `SLEV` (FSD-owner-confirmed default, logged as degraded) when absent. */
        ChrgBr: string;
        CdtrAgt: IsoAgent;
        Cdtr: Pacs008Party;
        CdtrAcct: Pacs008Account;
        Purp?: { Cd?: string; Prtry?: string };
        RgltryRptg: { Dtls: { Tp: 'BALANCE OF PAYMENTS'; Cd: '100' } };
        SplmtryData: {
          Envlp: {
            Doc: {
              PyeeRcvAmt: IsoAmount;
              PyeeFinSvcsPrvdrFee: IsoAmount;
              /** Schema-required - defaults to zero (in `PyeeRcvAmt`'s currency) when the callback carries no `payeeFspCommission`. */
              PyeeFinSvcsPrvdrComssn: IsoAmount;
            };
          };
        };
      };
    };
    SplmtryData: { Envlp: { Doc: { InitgPty: { Glctn: { Lat: '0'; Long: '0' } } } } };
  };
}

/** Mojaloop `transferState` translated to Tazama's `TxSts` (FSD §6.5.3) - `TxSts` is an unconstrained string in Tazama's real schema, so an untranslated value would be silently accepted and only fail later, downstream. */
export type TxSts = 'ACSC' | 'RJCT' | 'ACSP';

/**
 * pacs.002.001.12 output (US-PPA-11, FSD §6.5's mapping table + §7's full
 * worked JSON sample). `TxSts` is optional here (not on Tazama's real
 * schema) because an unrecognised `transferState` is left unmapped and
 * flagged rather than guessed - see `translateTxSts`.
 */
export interface Pacs002Message {
  TxTp: 'pacs.002.001.12';
  FIToFIPmtSts: {
    GrpHdr: {
      /** ULID, PPA-generated - never copied from the fulfil's `extensionList.GrpHdr.MsgId`, even when present (FSD §6.5.4; §6.4.3's contradicting table is the one that's wrong, R-11). */
      MsgId: string;
      CreDtTm: string;
    };
    TxInfAndSts: {
      /**
       * Resolved from the cached pacs.008 identifier mapping US-PPA-10 is
       * meant to write after a successful send - that write doesn't exist
       * yet (US-PPA-13), so this comes back empty/degraded in the current
       * pipeline, not because the resolution logic is wrong. See
       * `resolveOriginalIds`'s doc comment.
       */
      OrgnlInstrId: string;
      OrgnlEndToEndId: string;
      TxSts?: TxSts;
      /** `[]` for a domestic-currency transfer, a degraded case, or an error callback - never omitted (AC: "For error callbacks: ChrgsInf = []"). */
      ChrgsInf: Array<{ Amt: { Amt: number; Ccy: string }; Agt: { FinInstnId: { ClrSysMmbId: { MmbId: string } } } }>;
      /** Absent on an error callback - there is no `completedTimestamp` to source it from. */
      AccptncDtTm?: string;
      InstgAgt: { FinInstnId: { ClrSysMmbId: { MmbId: string } } };
      InstdAgt: { FinInstnId: { ClrSysMmbId: { MmbId: string } } };
    };
  };
}
