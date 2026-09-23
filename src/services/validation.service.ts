import { Ajv, type ValidateFunction } from 'ajv';
import pain001Schema from '../schemas/tms/pain.001.json' with { type: 'json' };
import pain013Schema from '../schemas/tms/pain.013.json' with { type: 'json' };
import pacs008Schema from '../schemas/tms/pacs.008.json' with { type: 'json' };
import pacs002Schema from '../schemas/tms/pacs.002.json' with { type: 'json' };
import type { Pacs002Message, Pacs008Message, Pain001Message, Pain013Message } from '../interfaces/translation.js';
import { loggerService } from '../logger.js';

/**
 * US-PPA-12: local validation against a pinned copy of Tazama's real ajv
 * schemas (`src/schemas/tms/*.json`, vendored verbatim - byte-for-byte, not
 * retyped - from `tms-service` commit `a55683bb48908b59de3a96d64b5f30e428f837e7`,
 * the latest commit touching `src/schemas` on `main` at the time of pinning;
 * see the AC's "pin an explicit, reviewed commit" requirement and the FSD
 * §6.5.2 open item this settles). Catches field-level drift before TMS's own
 * `removeAdditional: 'all'` silently strips the offending fields and returns
 * a false HTTP 200.
 *
 * `strict: false`: the vendored schemas trip ajv v8's `strictRequired` check
 * (`"not": { "required": ["TenantId"] }` at the schema root - a `not`
 * branch's own `required` isn't itself a sibling `properties` entry, which
 * strict mode flags even though it's valid, intentional JSON Schema). This
 * isn't a workaround for a defect in the schemas themselves -
 * `tms-service`'s own ajv config must already tolerate this same shape to
 * run these schemas at all, so matching that (not strict) is what "the same
 * ajv config TMS uses" (AC) actually means here.
 *
 * One `Ajv` instance, four validators, all compiled once at module load -
 * not recompiled per call.
 */
const ajv = new Ajv({ removeAdditional: 'all', allErrors: true, strict: false });

const pain001Validator = ajv.compile(pain001Schema);
const pain013Validator = ajv.compile(pain013Schema);
const pacs008Validator = ajv.compile(pacs008Schema);
const pacs002Validator = ajv.compile(pacs002Schema);

export interface ValidationResult {
  valid: boolean;
  /** ajv's own formatted error text - only set when `valid` is false. */
  errors?: string;
}

/**
 * Validates a *clone* of `message`, never the original - `removeAdditional:
 * 'all'` mutates whatever object it's handed, and the AC requires
 * validation to pass "with no fields stripped." Diffing the clone
 * before/after is how that's actually checked here, not assumed: a real
 * strip means this codebase's own builder emitted a field the pinned schema
 * doesn't recognise, which is a bug worth its own log line regardless of
 * whether validation otherwise passed.
 */
function runValidation(validate: ValidateFunction, message: unknown, messageType: string, envelopeId: string): ValidationResult {
  const clone = JSON.parse(JSON.stringify(message)) as unknown;
  const valid = validate(clone);
  if (JSON.stringify(clone) !== JSON.stringify(message)) {
    loggerService.warn(
      `${messageType} for ${envelopeId}: local validation removed field(s) not present in the pinned schema - the builder should not have emitted them`,
      'runValidation',
    );
  }
  return valid ? { valid: true } : { valid: false, errors: ajv.errorsText(validate.errors, { separator: '; ' }) };
}

export const validatePain001 = (message: Pain001Message, envelopeId: string): ValidationResult =>
  runValidation(pain001Validator, message, 'pain.001.001.11', envelopeId);

export const validatePain013 = (message: Pain013Message, envelopeId: string): ValidationResult =>
  runValidation(pain013Validator, message, 'pain.013.001.09', envelopeId);

export const validatePacs008 = (message: Pacs008Message, envelopeId: string): ValidationResult =>
  runValidation(pacs008Validator, message, 'pacs.008.001.10', envelopeId);

export const validatePacs002 = (message: Pacs002Message, envelopeId: string): ValidationResult =>
  runValidation(pacs002Validator, message, 'pacs.002.001.12', envelopeId);

/**
 * R-35: `EndToEndId`/`Dbtr`/`Cdtr`/`DbtrAcct`/`CdtrAcct` are already
 * schema-required (ajv catches a missing object outright), so this checks
 * something schema validation structurally cannot - that the identity value
 * inside each one was actually populated, not left as this codebase's own
 * empty-string degraded default (`readString`'s "empty string is absent"
 * convention, which flows through `buildPacs008` as `''` on a genuine
 * mapping gap - a value that satisfies `"type": "string"` but isn't a real
 * identifier). Returns the list of empty fields; `[]` means complete.
 */
const PACS008_IDENTITY_FIELDS: ReadonlyArray<{ name: string; read: (message: Pacs008Message) => string }> = [
  { name: 'PmtId.EndToEndId', read: (message) => message.FIToFICstmrCdtTrf.CdtTrfTxInf.PmtId.EndToEndId },
  { name: 'Dbtr.Nm', read: (message) => message.FIToFICstmrCdtTrf.CdtTrfTxInf.Dbtr.Nm },
  { name: 'Cdtr.Nm', read: (message) => message.FIToFICstmrCdtTrf.CdtTrfTxInf.Cdtr.Nm },
  { name: 'DbtrAcct.Nm', read: (message) => message.FIToFICstmrCdtTrf.CdtTrfTxInf.DbtrAcct.Nm },
  { name: 'CdtrAcct.Nm', read: (message) => message.FIToFICstmrCdtTrf.CdtTrfTxInf.CdtrAcct.Nm },
];

export function checkPacs008Completeness(message: Pacs008Message): string[] {
  return PACS008_IDENTITY_FIELDS.filter((field) => field.read(message) === '').map((field) => field.name);
}

/**
 * The pain.001/pain.013 counterpart of R-35: both messages carry the same
 * `PmtInf` identity blocks, and Tazama's schema only checks each is a
 * string, so an empty-string degraded default (e.g. no cached quote request
 * on a pain.013, R-32) would otherwise sail through validation and be sent
 * with blank payer/payee identity. Returns the list of empty fields; `[]`
 * means complete.
 */
type QuotePmtInf = Pain001Message['CstmrCdtTrfInitn']['PmtInf'] | Pain013Message['CdtrPmtActvtnReq']['PmtInf'];

const QUOTE_IDENTITY_FIELDS: ReadonlyArray<{ name: string; read: (pmtInf: QuotePmtInf) => string }> = [
  { name: 'PmtInfId', read: (pmtInf) => pmtInf.PmtInfId },
  { name: 'PmtId.EndToEndId', read: (pmtInf) => pmtInf.CdtTrfTxInf.PmtId.EndToEndId },
  { name: 'Dbtr.Nm', read: (pmtInf) => pmtInf.Dbtr.Nm },
  { name: 'Cdtr.Nm', read: (pmtInf) => pmtInf.CdtTrfTxInf.Cdtr.Nm },
  { name: 'DbtrAcct.Nm', read: (pmtInf) => pmtInf.DbtrAcct.Nm },
  { name: 'CdtrAcct.Nm', read: (pmtInf) => pmtInf.CdtTrfTxInf.CdtrAcct.Nm },
  { name: 'DbtrAgt.MmbId', read: (pmtInf) => pmtInf.DbtrAgt.FinInstnId.ClrSysMmbId.MmbId },
  { name: 'CdtrAgt.MmbId', read: (pmtInf) => pmtInf.CdtTrfTxInf.CdtrAgt.FinInstnId.ClrSysMmbId.MmbId },
];

const emptyQuoteFields = (pmtInf: QuotePmtInf): string[] =>
  QUOTE_IDENTITY_FIELDS.filter((field) => field.read(pmtInf) === '').map((field) => field.name);

export const checkPain001Completeness = (message: Pain001Message): string[] => emptyQuoteFields(message.CstmrCdtTrfInitn.PmtInf);

export const checkPain013Completeness = (message: Pain013Message): string[] => emptyQuoteFields(message.CdtrPmtActvtnReq.PmtInf);
