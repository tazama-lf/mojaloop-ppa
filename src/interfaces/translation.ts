/**
 * pain.001.001.11 output (US-PPA-08, FSD §6.5's mapping table). Shaped to
 * Tazama's actual pain.001 interface nesting (`CstmrCdtTrfInitn.GrpHdr`,
 * `.PmtInf`, `.PmtInf.CdtTrfTxInf`) so this isn't restructured again once
 * US-PPA-12 wires real schema validation - but only the fields this story's
 * AC actually names are populated. Tazama's schema requires more than that
 * (`PmtMtd`, `ReqdAdvcTp`, `ReqdExctnDt`, `ChrgBr`, `PmtTpInf`, `RgltryRptg`,
 * `SplmtryData`, full `DbtrAcct`/`DbtrAgt`/`CdtrAgt`/`CdtrAcct` identifiers,
 * among others) - those are intentionally left out rather than filled with
 * invented values; US-PPA-12's validation pass is what should surface the
 * true remaining gap, not a guess made here.
 */
export interface Pain001Message {
  TxTp: 'pain.001.001.11';
  CstmrCdtTrfInitn: {
    GrpHdr: {
      /** ULID, pinned at first assembly and reused verbatim on retry (FSD §6.5.4). */
      MsgId: string;
      CreDtTm: string;
      InitgPty: Pain001Party;
    };
    PmtInf: {
      /** quoteId. */
      PmtInfId: string;
      Dbtr: Pain001Party;
      CdtTrfTxInf: {
        PmtId: {
          /** transactionId. No `InstrId` on this message (R-20) - `PmtId` here carries `EndToEndId` only. */
          EndToEndId: string;
        };
        Amt: {
          InstdAmt: { Amt: { Amt: number; Ccy: string } };
          /** Present only when a cached FX quote exists - absent is expected for a domestic-currency quote, not degraded. */
          EqvtAmt?: {
            Amt: { Amt: number; Ccy: string };
            CcyOfTrf: string;
            XchgRateInf?: { UnitCcy: string; XchgRate: number };
          };
        };
        Cdtr: { Nm: string };
      };
    };
  };
}

interface Pain001Party {
  Nm: string;
  Id?: { PrvtId: { DtAndPlcOfBirth: { BirthDt: string } } };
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
      SttlmInf?: { SttlmMtd: string };
    };
    CdtTrfTxInf: {
      /** `transferId` (InstrId) / decoded ILP `transactionId` (EndToEndId). */
      PmtId: { InstrId: string; EndToEndId: string };
      /** The transfer's own settlement amount (payee/target currency). */
      IntrBkSttlmAmt: { Amt: { Amt: number; Ccy: string } };
      /** Cached FX quote's `sourceAmount` (payer currency) - absent (whole `InstdAmt` omitted) for a domestic-currency transfer, same reasoning as pain.001's `EqvtAmt`. */
      InstdAmt?: { Amt: { Amt: number; Ccy: string } };
      /** From the cached Quote callback - absent (degraded) if the callback never cached. */
      ChrgBr?: string;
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
      Purp?: { Cd: string };
    };
    /** Constant per FSD §6.5.1 - not derived from any event field. */
    RgltryRptg: { Dtls: { Tp: 'BALANCE OF PAYMENTS'; Cd: '100' } };
    RmtInf?: { Ustrd: string };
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
 * AC-named-fields-only scoping as `Pain001Message` above, shaped to
 * Tazama's real nesting (`CdtrPmtActvtnReq.GrpHdr`, `.PmtInf`,
 * `.PmtInf.CdtTrfTxInf`).
 */
export interface Pain013Message {
  TxTp: 'pain.013.001.09';
  CdtrPmtActvtnReq: {
    GrpHdr: {
      /** ULID, PPA-generated - never copied from the callback's `extensionList`, even when present (deliberate deviation from the Mojaloop reference mapping). */
      MsgId: string;
      CreDtTm: string;
    };
    PmtInf: {
      /** Quote `expiration`. */
      XpryDt: { DtTm: string };
      CdtTrfTxInf: {
        /**
         * Only present when the callback's `extensionList` carries a
         * `CdtTrfTxInf.ChrgBr` extension key - not a native FSPIOP quote-
         * callback field. Absent rather than defaulted when the key isn't
         * there (see `resolveChrgBr`'s doc comment).
         */
        ChrgBr?: string;
        SplmtryData: {
          Envlp: {
            Doc: {
              PyeeRcvAmt: { Amt: { Amt: number; Ccy: string } };
              PyeeFinSvcsPrvdrFee: { Amt: { Amt: number; Ccy: string } };
              PyeeFinSvcsPrvdrComssn?: { Amt: { Amt: number; Ccy: string } };
            };
          };
        };
      };
    };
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
