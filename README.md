# cch-ppa

Payment Platform Adaptor (PPA) for the COMESA Clearing House.

## Overview

PPA sits between the Mojaloop Adaptor (MLA) and Tazama's Transaction Monitoring
Service (TMS). Its intended job, end to end: receive Mojaloop payment-lifecycle
events (Quote, FX Quote, Transfer, FX Transfer) from the MLA, durably persist
each event before acknowledging it, deduplicate and classify incoming events,
correlate related events into a single transaction state, translate that state
into Tazama's ISO 20022 message set (`pain.001`, `pain.013`, `pacs.008`,
`pacs.002`), validate the result against Tazama's pinned schemas, and dispatch
it to TMS with retry and circuit-breaking.

In short: **Mojaloop event → validate → dedupe/classify → correlate →
translate to ISO 20022 → validate → send to TMS.**

## Status

**Implemented today:** the ingress boundary (US-PPA-01), the write-ahead
durability layer (US-PPA-02, including an auto-resume sweep addendum),
envelope validation (US-PPA-03), and the full US-PPA-04/05/06/07 processing
chain — idempotency, classification, correlation, and domestic/cross-border
discrimination — wired into one real pipeline stage (`pipeline.service.ts`)
that runs fire-and-forget after every ack, and is reused by the startup
sweep. See [Todos](#todos) for the exact per-story breakdown, including
what's intentionally deferred and why.

**Not yet implemented:** translation to ISO 20022 and the send to TMS
(Epic 7, US-PPA-08 onward). Every inbound envelope is durably persisted,
acknowledged, correlated, classified, and (for TRANSFER) discriminated —
but a genuine, non-duplicate, cross-border/non-TRANSFER trigger has nothing
left to hand off to yet, so it deliberately stays `pending` until Epic 7
lands. That's the remaining gap between "what this README describes as
PPA's job" and "what's running right now."

## Architecture

```
src/
├── index.ts                 # Entrypoint - boot/shutdown lifecycle
├── config.ts                # Typed env config, resolved once at boot
├── logger.ts                # pino-backed logging wrapper
├── router.ts                # Route registration + handlers
├── clients/
│   ├── fastify.ts           # HTTPS/mTLS server, ajv validation, swagger
│   ├── postgres.ts          # Write-ahead/DLQ store connection (pg.Pool)
│   ├── cache.ts             # ValKey: reachability probe, correlation merge, quote-id-map
│   └── metrics-server.ts    # Prometheus scrape endpoint - separate listener, no mTLS
├── services/
│   ├── health.service.ts          # Liveness/readiness logic
│   ├── write-ahead.service.ts     # Persist, resolve, dead-letter, startup sweep
│   ├── classification.service.ts  # Trigger + cacheable-content classification, anchor extraction (US-PPA-05)
│   ├── correlation.service.ts     # Anchor resolution (incl. quote-id-map lookup) + cache-merge orchestration (US-PPA-05/06)
│   ├── idempotency.service.ts     # US-PPA-04's atomic check-and-set
│   ├── discrimination.service.ts  # US-PPA-07: domestic vs. cross-border, silent discard
│   ├── metrics.service.ts         # Prometheus counters (prom-client), starting with US-PPA-07's domestic-discard counter
│   └── pipeline.service.ts        # Composes US-PPA-04/05/06/07 into one real post-ack stage
├── interfaces/               # Shared TypeScript types, one file per domain
└── schemas/                  # JSON Schema (envelope) + OpenAPI route schemas + DDL
```

**Ingress (US-PPA-01):** four per-action POST endpoints
(`/QUOTES`, `/FXQUOTES`, `/TRANSFERS`, `/FXTRANSFERS`) plus `/health/live`
and `/health/ready`, served exclusively over mutual TLS (`requestCert` +
`rejectUnauthorized`, TLS 1.2 minimum). Each endpoint accepts both legs of
its event type (request and callback), distinguished by the envelope's
`msgType`, not by a separate endpoint per leg. Swagger UI is mounted at
`/documentation`.

**Write-ahead persist (US-PPA-02):** before acknowledging MLA, PPA checks
that both its write-ahead store (PostgreSQL) and ValKey are reachable — a
503 on either, with no persist and no ack. If both are reachable, the
envelope is written atomically before returning 200; a write failure after a
successful reachability check also returns 503. See `src/schemas/write-ahead.ts`
for the table DDL.

**Envelope validation (US-PPA-03):** the ingress ajv schema already enforces
the story's structural checks; on rejection, the envelope is written to the
DLQ as `failed` (with a synthetic id if `id` itself is missing) alongside
the specific failed check, then a 400 is returned as before.

**Idempotency before translation (US-PPA-04):** `claimTriggerOnce(id, isoMessageType)`
does an atomic check-and-set against a dedicated `processed_pairs` table before any
trigger event (Quote/Transfer request or callback) would be translated — a repeat is
silently dropped. FXQUOTE/FXTRANSFER are never triggers, so idempotency doesn't apply
to them at all.

**Classification and correlation (US-PPA-05/06):** every event resolves to a shared
transaction anchor (`correlation.service.ts`'s `resolveAnchor`) and merges its
cacheable data into one accumulated ValKey hash per leg (`cache.ts`'s `mergeState`,
an atomic Lua script), regardless of whether the event also triggers a message.
QUOTE callback and FXTRANSFER callback can't resolve their own anchor from their
body — each looks up an id-map entry its own request/prepare leg wrote, with a
bounded retry (one generalized mechanism, `IdMapNamespace`, not duplicated per
event type). Anchor field paths were confirmed directly with the MLA developer
after the corridor capture alone proved ambiguous (a single Kafka record can
carry both an ISO-transformed and an FSPIOP-native rendering side by side) —
see the US-PPA-05 Todos below for the corrected paths and what was wrong
before that confirmation. Built and fully tested (including against real
ValKey, not just `ioredis-mock`).

**Metrics (prep for US-PPA-07):** a separate Prometheus scrape endpoint
(`GET /metrics` on its own listener, `METRICS_PORT`, default `9464`) —
plain HTTP, no mTLS, deliberately not a route on the ingress Fastify
instance. CCH's confirmed monitoring stack is Prometheus/Grafana/Loki/
Tempo/Mimir (System Deployment IDD §10); Prometheus scrapes over the
cluster-internal network, never through the public load balancer MLA's
traffic uses, so this listener relies on network segmentation rather than
TLS client certs — putting it behind the same mTLS as ingress would mean
either breaking US-PPA-01's "exactly one allow-listed certificate" contract
or mixing an external caller's trust domain with an internal scraper's.
Verified against a real container: confirmed listening, confirmed serving
real Prometheus exposition format, confirmed the main ingress port has no
`/metrics` route (a genuinely separate instance, not just a separate path).

**Startup sweep (addendum to US-PPA-02):** on boot, PPA finds any `pending`
write-ahead entries left over from a crash (PPA died after acking MLA but
before finishing processing) and auto-resumes them, bounded by a retry
budget (`WRITE_AHEAD_MAX_ATTEMPTS`) before falling to the DLQ. This is
distinct from US-PPA-15's _manual_ DLQ replay, which is for entries that are
genuinely broken, not merely crash-orphaned.

**Pipeline wiring (composes US-PPA-04/05/06/07):** `pipeline.service.ts`'s
`processEnvelope` is the one real post-persist stage, shared by both live
traffic and the startup sweep's `reprocess` hook: correlate/merge (US-PPA-06) →
classify the trigger (US-PPA-05) → idempotency claim (US-PPA-04) → domestic/
cross-border discrimination for TRANSFER (US-PPA-07). Each non-error outcome
resolves the write-ahead entry; only a genuine surviving trigger (non-duplicate,
non-domestic) is left `pending` and throws, since there is still nothing to
translate/send it to (Epic 7) — the sweep's own bounded retry-then-DLQ budget
is what decides that entry's fate, not this stage.

Called from `router.ts` **fire-and-forget, after** the 200 ack — a deliberate
choice, not a default: MLA already has its ack, and the FSD's own async design
(§6.3 step 2) doesn't expect the ack to wait on this. A failure here isn't
lost — the entry stays `pending` and is picked up by the startup sweep on next
restart, via the exact same `processEnvelope` function.

## Configuration

All configuration is environment-driven (`src/config.ts`), resolved once at
boot; a missing _required_ variable fails startup rather than failing at
first use. Copy `.env.template` to `.env` and adjust for local development.

| Variable                                      | Default                              | Purpose                                                                                            |
| --------------------------------------------- | ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| `FUNCTION_NAME`                               | `payment-platform-adaptor`           | Logger service name                                                                                |
| `NODE_ENV`                                    | `dev`                                | `dev`/`test`/`production` — gates `DOCS_INSECURE_HTTP`                                             |
| `HOST` / `PORT`                               | `0.0.0.0` / `3002`                   | Bind address                                                                                       |
| `LOG_LEVEL` / `LOG_PRETTY`                    | `info` / `false`                     | pino logging                                                                                       |
| `MTLS_CERT_PATH`/`_KEY_PATH`                  | `certs/ppa-server.{crt,key}`         | PPA's own server certificate/key                                                                   |
| `MTLS_CA_PATH`                                | `certs/mla-client-ca.crt`            | CA (or single leaf) MLA's client cert must chain to                                                |
| `DOCS_INSECURE_HTTP`                          | `false`                              | **Dev only.** Serves plain HTTP, no mTLS on any route — refused outside `NODE_ENV=dev`. See below. |
| `PG_HOST`/`PORT`/`USER`/`PASSWORD`/`DATABASE` | `localhost`/`5432`/`ppa`/`ppa`/`ppa` | Write-ahead/DLQ store (PostgreSQL)                                                                 |
| `PG_SSL`                                      | `false`                              | Enable TLS to Postgres                                                                             |
| `PG_POOL_MAX`                                 | `10`                                 | Connection pool size                                                                               |
| `WRITE_AHEAD_MAX_ATTEMPTS`                    | `3`                                  | Startup sweep's auto-resume budget before dead-lettering                                           |
| `CACHE_HOST`/`PORT`/`PASSWORD`/`DB`           | `localhost`/`6379`/-/`0`             | ValKey (reachability probe only, so far)                                                           |
| `CACHE_CORRELATION_TTL_SECONDS`               | `300`                                | Correlation-state TTL (static default, not the FSD's real formula — see below)                     |
| `METRICS_HOST`/`METRICS_PORT`                 | `0.0.0.0`/`9464`                     | Prometheus scrape endpoint — separate listener, no mTLS                                            |

## Local Development

```bash
npm install
cp .env.template .env      # adjust paths/credentials as needed
npm run build
npm start
```

There is no `npm run dev` (no live-reload script yet) — `build` then `start`
is the only supported local run path today.

**Browsing `/documentation` without a client cert:** set
`DOCS_INSECURE_HTTP=true` in `.env` (dev only; refused to boot outside
`NODE_ENV=dev`) and hit `http://localhost:3000/documentation`. This disables
mTLS on _every_ route, not just the docs — there's no per-route TLS in
Fastify.

**Testing the real mTLS path** (with `DOCS_INSECURE_HTTP` unset), using the
dev cert set in `certs/`:

```bash
npm run curl:mtls          # presents the client cert - expect 200
npm run curl:mtls:reject   # no client cert - expect a TLS handshake failure, not a 401
```

## Docker / Deployment

`docker-compose.yml` runs the full local stack: `ppa`, `postgres` (the
write-ahead/DLQ store), and `valkey`. Certs are bind-mounted from `./certs`
read-only, never baked into the image — `Dockerfile`'s final stage only
copies `build/` and `node_modules`, and `.dockerignore` excludes `certs/`.

```bash
docker compose up --build -d
docker compose logs ppa -f
docker compose down          # add -v to also drop the Postgres/ValKey volumes
```

The image is a three-stage build (`builder` compiles TS → JS,
`dep-resolver` strips dev dependencies, `run-env` is
`distroless/nodejs22-debian12:nonroot`) — no shell, no npm, no dev tooling in
the final image.

**Monitoring overlay (optional, local dev only):** `docker-compose.monitoring.yml`
adds a Prometheus instance scraping PPA's `/metrics` — deliberately a separate
compose file, not part of the base stack, since CCH's real Prometheus is a
shared, cluster-wide instance outside this repo's scope (System Deployment
IDD §10), not a per-service dependency `docker-compose.yml` should own.

```bash
docker compose -f docker-compose.yml -f docker-compose.monitoring.yml up --build -d
# Prometheus UI: http://localhost:9090 - Status > Targets should show "ppa" as UP
```

## Testing

```bash
npm test          # Jest, coverage enforced (95% functions / 92% lines & statements)
npm run test:watch
npm run lint       # eslint + prettier --check
npm run fix        # eslint --fix + prettier --write
```

Tests run against **in-memory, hermetic** stand-ins, not real infrastructure:
`pg-mem` for Postgres (`__tests__/helpers/postgres-mock.ts`) and
`ioredis-mock` for ValKey (`__tests__/helpers/cache-mock.ts`), both swapped
in via `jest.unstable_mockModule` (Jest runs as real ESM here —
`--experimental-vm-modules` is required, already wired into the `test`
script). This means `npm test` needs **no Docker, no real database** — but
also means real-infrastructure behavior (actual mTLS handshakes, actual
Postgres/ValKey semantics) is verified manually against `docker-compose.yml`
rather than in CI. See the 🚩-flagged items below for exactly what that
manual-only gap covers.

A `pre-push` Husky hook (`.husky/pre-push`) runs `npm test` before every
push.

## Todos

### US-PPA-01 — Expose Per-Action Inbound Endpoints Over Mutual TLS

- [x] Implement the four POST endpoints (`/QUOTES`, `/FXQUOTES`, `/TRANSFERS`, `/FXTRANSFERS`) and both health endpoints (`/health/live`, `/health/ready`)
- [x] Configure the mTLS allow-list to contain exactly MLA's certificate (or its CA)
- [x] Wire `/health/live` and `/health/ready` to their respective, instance-local-only scopes
- [x] Write tests (Jest) covering the four POST endpoints (valid/invalid envelope) and each health endpoint's behaviour
- [ ] 🚩 DEFERRED: mTLS handshake test — valid certificate accepted, missing/unrecognised certificate rejected at the TLS layer. Needs real self-signed certs (CA, valid client leaf, untrusted leaf) and a live HTTPS handshake; not coverable via Fastify's `inject()`. See `TODO(US-PPA-01 follow-up)` in `src/clients/fastify.ts`.

### US-PPA-02 — Write-Ahead Persist Before Acknowledging MLA

- [x] Implement the step-1 reachability check ahead of any other processing (write-ahead store only — see 🚩 below)
- [x] Implement the atomic write-ahead persist and the durable-ack gate before returning 200
- [x] Implement the write-ahead entry's lifecycle (`resolveWriteAhead`/`markWriteAheadFailed` — clear on success, mark failed on dead-letter). Not yet called by anything: no pipeline exists to reach step 9 or dead-letter from.
- [x] Write tests (Jest) covering: reachable, unreachable, a write failure after a successful reachability check (`__tests__/router.test.ts`, `__tests__/write-ahead.service.test.ts`) — against `pg-mem`, not a real Postgres
- [x] Write-ahead store technology confirmed: **PostgreSQL** (FSD §4.7's hosting-location decision has landed). Schema in `src/schemas/write-ahead.ts`; sizing against peak TPS (125) not yet load-tested.
- [x] Step-1 gate now also checks ValKey reachability (`src/clients/cache.ts`, ioredis) — 503 if either it or the write-ahead store is unreachable. `/health/ready` still deliberately excludes ValKey, per the FSD's shared-dependency reasoning.
- [ ] 🚩 DEFERRED: step-1 gate does not yet check the PPA→TMS circuit breaker (US-PPA-13) — that story/client doesn't exist in this repo yet.
- [x] Real-Postgres smoke test run manually against `docker-compose.yml` (schema created at boot, `POST /QUOTES` → 200 → row persisted → `/health/ready` true). Not yet automated as a Jest integration test — `pg-mem` remains the automated coverage.
- [x] Real-ValKey smoke test run manually against `docker-compose.yml`'s new `valkey` service — `POST /QUOTES` → 200 with ValKey up, → 503 with it stopped, `/health/ready` unaffected either way. Not yet automated as a Jest integration test — `ioredis-mock` remains the automated coverage.
- [ ] 🚩 DEFERRED: confirming MLA doesn't advance its Kafka offset on a 503 — MLA-side behavior, outside this repo's test surface.

#### Addendum — Auto-Resume of Crash-Orphaned `pending` Entries

The original story left an open question: what happens to an entry that's
durably `pending` because PPA crashed _after_ acking MLA but _before_
completing the pipeline? MLA has already advanced its Kafka offset by then —
it will never resend that event, so PPA's own write-ahead store is the only
place that event still exists.

US-PPA-15's operator-triggered replay is the wrong mechanism here: that
story is for entries that reached `failed` because something was actually
wrong with them (rejected by validation/TMS, retries exhausted). A
crash-orphaned `pending` entry has nothing wrong with it — the message was
fine, the process just died mid-flight. Requiring manual replay for every
routine restart/deploy blip would defeat the entire purpose of write-ahead
logging (compare: WAL replay on database restart is always automatic, never
operator-gated).

- [x] Implement a startup sweep (`sweepPendingEntries` in `src/services/write-ahead.service.ts`) that finds `pending` entries on boot and auto-resumes them via an injected `reprocess` hook
- [x] Bound auto-resume by a retry budget (`WRITE_AHEAD_MAX_ATTEMPTS`, default 3) so a genuinely poisonous entry still converges to the DLQ instead of retrying forever — the same retry-then-dead-letter shape US-PPA-13 already applies to TMS delivery, not a new pattern
- [x] Add an `attempts` column (idempotent `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`) to track the budget
- [x] Write tests (Jest) covering: nothing pending, resume-and-resolve on success, increment-and-stay-pending under budget, dead-letter-with-`SWEEP_EXHAUSTED` on exhaustion
- [x] Real-Postgres smoke test: seeded real leftover `pending` rows from an earlier session, restarted the `ppa` container three times, watched `attempts` climb 1→2→3 and the entries land in `failed` with a clear error, confirmed a 4th restart touches nothing further
- [ ] 🚩 DEFERRED: `reprocess` is currently a stub that always fails (`"Epic 7 processing pipeline is not implemented yet"`) — Epic 7's actual validate/dedupe/correlate/translate/send-to-TMS pipeline doesn't exist in this repo yet, so every entry currently converges to the DLQ after 3 restarts rather than actually resuming. The mechanism is correct and tested; the real hook-up happens when Epic 7 lands.

### US-PPA-03 — Validate the Incoming Envelope

The story's five structural checks (`msgType`/`eventType` are valid enums,
`id`/`fspiop-source` non-empty, `body` non-null) turned out to already be
fully covered by US-PPA-01's ingress ajv schema (`src/schemas/event-envelope.json`)
— that schema was added as an implementation default during US-PPA-01, ahead
of this story, and happens to enforce the same checks almost 1:1. Re-implementing
that check logic here would be pure duplication.

What ajv's rejection _didn't_ do, though, and what this story actually
requires: a rejected envelope has to land in the DLQ with the specific
failed check logged — not just vanish with a bare 400. That gap is real and
is what got implemented.

No PII masking step was needed on PPA's side: party-identity fields are
already tokenized upstream, before MLA ever consumes the event (FSD
§4.6/§4.7/§10.3's PII-protection component) — by the time PPA sees an
envelope, there's nothing left to mask.

- [x] Structural validation checks — already satisfied by US-PPA-01's ajv ingress schema (see above); no new check logic needed
- [x] Wire the dead-letter path: `Fastify.setErrorHandler` now writes a `failed` write-ahead/DLQ entry (`writeAheadValidationFailure`) with the specific failed check whenever ajv rejects an envelope, before the existing 400 response — the 400 itself is otherwise unchanged
- [x] A missing `id` (or any field an INSERT would otherwise require) gets a synthetic `invalid:<uuid>` id so the rejected payload is never silently discarded for lack of a key
- [x] Write tests (Jest) covering: missing required field → 400 + DLQ entry with synthetic id, unrecognised field → 400 + DLQ entry under its own id, both asserting the actual DB row, not just the response code
- [x] Confirmed a 400 is a safe, designed response, not an unspecified one: MLA's own error-handling table (message-ingestion FSD §5.6) explicitly covers "PPA returns a 4xx" — **no retry** ("retrying will not help"), **no stall**, MLA logs the envelope as an error, raises an ops alert, and advances its offset immediately so one bad envelope never blocks the partition behind it. Retry-with-backoff is reserved for 5xx/timeout only.
- [ ] 🚩 NOTED: the FSD is internally inconsistent on this exact point — §5.6 states the 4xx→advance-offset behaviour plainly, but §12 Open Item #8 simultaneously lists the same question as unconfirmed between CCH and Paysys. The _design_ is clear and safe; it just lacks final stakeholder sign-off in the source document. Nothing to build differently here — flagging for whoever tracks FSD sign-off.

### US-PPA-04 — Enforce Idempotency Before Translation

This story's own key (`{id}:{isoMessageType}`) is the _output_ of classification (US-PPA-05) — its Method even says "proceed to translation **and classification** (US-PPA-05 onward)," which only makes sense if classification has already run. The story numbering doesn't reflect this dependency. Rather than build a disposable PPA-04-only helper, the trigger→`isoMessageType` slice was pulled forward as the first real piece of US-PPA-05's own classification logic (`src/services/classification.service.ts`), sourced from FSD §6.4.1's table — to be _extended_, not duplicated, when US-PPA-05's full scope (caching/enrichment) is built.

Scope correction along the way: this check applies only to **trigger** events (Quote request/callback, Transfer prepare/fulfil) — FXQUOTE/FXTRANSFER are enrichment/correlation-only and never reach translation, so they're correctly excluded, not an oversight.

- [x] Implement the atomic check-and-set, keyed on `{id}:{isoMessageType}` — `src/services/idempotency.service.ts`'s `claimTriggerOnce`, backed by a dedicated `processed_pairs` table (`src/schemas/idempotency.ts`) — separate from `write_ahead` deliberately: this tracks a dedup _fact_, not an envelope record, so it isn't a second write-path on the same store (that would contradict FSD §4.7's "one store, two write paths, not a third mechanism" for write-ahead/DLQ specifically — a different concern from this one)
- [x] TTL: rows are never purged — Postgres, not ValKey, so there's no eviction-driven risk to guard against, and "never expires" trivially satisfies "must exceed the widest re-delivery window". Revisit only if table growth becomes an operational concern.
- [x] Write tests (Jest) covering: first event of a pair claimed, a repeat dropped, a transfer terminal-state repeat with a different `TxSts` still dropped (the key is blind to `TxSts` by design — it lives in the envelope body, not the key), different `isoMessageType`s for the same `id` are distinct pairs, and a concurrent-replica race resolving to exactly one winner
- [x] Real-Postgres smoke test: confirmed `processed_pairs` (composite PK `(id, iso_message_type)`) is created at boot against `docker-compose.yml`
- [x] WIRED: `claimTriggerOnce`/`classifyTrigger` are called from `pipeline.service.ts`'s `processEnvelope`, the real post-ack stage shared by `router.ts` (fire-and-forget) and the startup sweep's `reprocess` hook. What's still missing is only the translation stage itself (Epic 7) — a surviving, genuine trigger is left `pending` and throws, deliberately, since there's nothing to hand it to yet.
- [ ] 🚩 DEFERRED: confirming with the Mojaloop Partner whether conflicting terminal states can actually occur on COMESA's DRPP — external/upstream confirmation, not resolvable from this repo

### US-PPA-05 — Classify Each Event's Trigger and Caching Behaviour

`classification.service.ts` already delivered the trigger/`isoMessageType` half (pulled forward for US-PPA-04). This pass added the second, independent axis (`classifyCacheable`) and, underneath both, the hardest actual problem: **correlating every event in a payment leg to one shared anchor**, verified against a real corridor capture (`DRPP_Kafka_E2E_Pack`, cited by the FSD itself in US-MLA-05), not just the FSD's prose tables.

**What the real data confirmed:**

- The anchor (transactionId/transferId) is present directly in the body for QUOTE request, FXQUOTE (both legs), and FXTRANSFER request — but at a _different_ JSON path per event type, and for TRANSFER it's `envelope.id` itself, no body read needed. No single flat field read covers every case.
- **QUOTE callback carries no anchor at all** — confirmed empirically by decoding a real `putQuotesByID` record: its only identifier is its own `quoteId`, not the transaction anchor. This is a trigger event (`pain.013`), so it's on the critical path, not an edge case.
- Fixed with a small side-mapping (`<namespace>-id-map:<id> → anchor`), written by the request/prepare leg and read by the callback — the same idiom the FSD itself already uses elsewhere (§6.4.5, for a different pair) — with a bounded retry (3 attempts, 100/200/300ms) if the callback is processed before the mapping lands, matching the FSD's own out-of-order-arrival pattern (§6.4.8).
- FXTRANSFER callback has the same shape of gap (its canonical body is the ISO-transformed egress form, no FSPIOP identifiers at all) — **resolved the same way as QUOTE callback**: `cache.ts`'s id-map mechanism was generalized (`IdMapNamespace`: `'quote' | 'fxtransfer'`) rather than duplicated, so both callbacks share one implementation.

**Addendum — field paths corrected after direct confirmation from the MLA developer.** The capture data alone was ambiguous: a single Kafka record can carry _both_ an ISO 20022-transformed rendering and the original FSPIOP-native body side by side, and only one of them is what MLA actually forwards as `envelope.body`. Guessing from the capture led to wrong paths for QUOTE, FXQUOTE, and FXTRANSFER's request leg (all initially assumed the ISO form, `CdtTrfTxInf.PmtId.EndToEndId`). Confirmed with MLA: the canonical body is FSPIOP-native (flat) for every "start"/request leg, and ISO-transformed (`{GrpHdr, TxInfAndSts}`, no FSPIOP identifiers) for "egress"/some callback legs — the axis is **which Kafka record is canonical for that leg, not the event type**. Corrected paths, now used by `extractDirectAnchor`:

| Event                | Anchor path                                                                                                          |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| QUOTE request        | `body.transactionId` (flat, top-level)                                                                               |
| QUOTE callback       | not present — id-map                                                                                                 |
| FXQUOTE (both legs)  | `body.conversionTerms.determiningTransferId`                                                                         |
| TRANSFER (both legs) | `envelope.id` (unaffected by any of this — never reads body)                                                         |
| FXTRANSFER request   | `body.determiningTransferId` (flat, top-level — the same field also _is_ the FX-linkage signal US-PPA-07 checks for) |
| FXTRANSFER callback  | not present — id-map                                                                                                 |

TRANSFER was never at risk since it never reads `body` for its anchor. QUOTE/FXQUOTE/FXTRANSFER-request were wrong until this correction — worth being explicit that this was a real bug in already-shipped code, not just a documentation nit.

- [x] Implement the classification-table lookup's second axis — `classifyCacheable` (`src/services/classification.service.ts`)
- [x] Resolve the correlation anchor per event type — `extractDirectAnchor` (pure, direct-field cases) + `resolveAnchor` (`src/services/correlation.service.ts`, adds the id-map lookup + bounded retry for QUOTE and FXTRANSFER callbacks)
- [x] Wire the unconditional cache write — `correlateEvent` orchestrates resolve-anchor → establish id-map (QUOTE/FXTRANSFER request legs only) → merge, for every event regardless of trigger status
- [x] Write tests (Jest) covering every classification-table row, the anchor-resolution table (including both callbacks' race-then-resolve and exhausted-retry paths), and end-to-end `correlateEvent` for both QUOTE and FXTRANSFER — several seeded with the real DRPP transferId, not synthetic values
- [x] WIRED: `correlateEvent` is called from `pipeline.service.ts`'s `processEnvelope` — see the Architecture section's "Pipeline wiring" note. Routing to a trigger's translation story (US-PPA-08/09/10/11) still has nothing to route to (Epic 7), so a genuine trigger is left `pending` past this point, not silently dropped.
- [ ] 🚩 LIKELY UNREACHABLE IN PRACTICE: "unclassifiable combination" dead-lettering — ajv's ingress schema already constrains `eventType`/`msgType` to their enum values, so every combination reaching this step is already one of the 8 known pairs. Not implemented as a separate path for this reason; flagging honestly rather than pretending it's needed.

### US-PPA-06 — Accumulate Cacheable Data into the Correlation Cache

- [x] Implement the atomic read-modify-write against ValKey — `mergeState` (`src/clients/cache.ts`), a Lua `EVAL` (`HSETNX` createdAt + `HSET` the one field this event owns + `EXPIRE`), applied uniformly regardless of whether the event also triggers. Verified against real ValKey (not just `ioredis-mock`): two sequential merges via the real `ioredis` client confirm `createdAt` survives a second `HSETNX` attempt and two different fields both land in the same entry.
- [x] TTL: static config (`CACHE_CORRELATION_TTL_SECONDS`, default `300`) rather than the FSD's real formula (`max(expected transaction timeout, worst-case MLA→PPA transit + Kafka lag) + buffer`, §9.3) — deliberate simplification, on hold pending real DRPP transit/lag numbers; 300s covers any realistic COMESA cross-border window plus lag with headroom in the meantime.
- [x] WIRED: see US-PPA-05 above — same call site.
- [x] Write tests (Jest) covering: first merge creates the entry, a second merge to a different field accumulates without disturbing the first, `createdAt` is preserved across merges (concurrent-replica-safe by construction — see `mergeState`'s doc comment for why per-field merges never conflict), and the field-less "touch only" path (TRANSFER events)
- [ ] 🚩 DEFERRED: the ValKey-unreachable hard-stop at cache-write time isn't separately tested — step 1's existing reachability gate (US-PPA-02) already covers this in practice, and `mergeState` throws if the client was never initialized, but no dedicated test exercises a mid-write ValKey outage specifically

### US-PPA-07 — Discriminate Domestic vs. Cross-Border Transfers

The story's own description brackets in FXTRANSFER (`"for TRANSFER [and FXTRANSFER] trigger events"`), but this is a known, already-flagged issue in the story doc itself (review finding R-21, Low, Open): FSD §6.4.1 classifies FXTRANSFER as correlation/audit-only, so it never reaches trigger classification at all. This already matches what's built — `classifyTrigger` always returns `null` for FXTRANSFER — so todo #4 below is effectively pre-resolved by the existing design, not left open.

**Metrics infrastructure built ahead of the discriminator itself** — a real
Prometheus counter (`ppa_domestic_transfer_discarded_total`), not the
placeholder-JSON-snapshot approach an earlier reference project used. That
reference's own code comment explicitly disclaimed itself as "not a
substitute for a real metrics backend once there is more than one replica
to aggregate across" — and PPA is explicitly horizontally scaled (HPA floor
of 2+, System Deployment IDD §6.2), so a per-process counter would silently
undercount in production. CCH's monitoring stack (Prometheus/Grafana/Loki/
Tempo/Mimir) is confirmed, not proposed (IDD §10), so building the real
thing was the correct call, not scope creep.

- [x] Metrics infrastructure: `prom-client`-based `Registry` + `Counter` (`src/services/metrics.service.ts`), a dedicated `GET /metrics` Prometheus scrape endpoint on its own listener (`src/clients/metrics-server.ts`, `METRICS_PORT`, no mTLS — see the Architecture section above for why). Verified with a real Prometheus instance (`docker-compose.monitoring.yml`, kept separate from the base stack — see Docker/Deployment), not just a raw `curl` against the endpoint: confirmed the `ppa` scrape target reports `health: up`, and confirmed `ppa_domestic_transfer_discarded_total` is actually queryable through Prometheus's own PromQL API — real end-to-end scrape-and-aggregate, not just "the endpoint responds."

**Addendum — `determiningTransferId` doesn't live where the AC implies.** Read literally, the AC checks "the event body" (the TRANSFER prepare's own) for `determiningTransferId`. That field never appears there on the wire — confirmed both by a real DRPP capture and by the FSD's own §6.4.2 table, which lists it only under FX Transfer's carries. A literal implementation would misclassify every real cross-border transfer as domestic. Implemented instead as: `fxQuote`/`fxQuoteCallback` present in the correlation cache, **or** the cached `fxTransfer` data's top-level `determiningTransferId` (`discrimination.service.ts`'s `isCrossBorder`) — reusing US-PPA-05/06's own cache rather than re-reading a field that isn't there. No retry added for the AC's "FX state absent, `determiningTransferId` present" race case: the AC's own intent is to proceed immediately, degraded, mirroring the FSD's stance (§6.4.1) against blocking Transfer prepare on correlation timing.

A domestic discard calls `resolveWriteAhead`, not just the counter — leaving the entry `pending` would let the startup sweep (US-PPA-02 addendum) keep re-processing it every restart and eventually dead-letter it once its retry budget is exhausted, directly violating the AC's "no DLQ entry" requirement. This is a genuine terminal outcome, not a failure.

- [x] Implement the FX-state-and-linkage-field check — `isCrossBorder` (`src/services/discrimination.service.ts`)
- [x] Implement the silent-discard path for domestic transfers (no TMS message, no DLQ entry, no alert — `discriminateTransfer` increments `domesticTransferDiscardedCounter` and resolves the write-ahead entry)
- [x] Write tests (Jest) covering: cross-border via `fxQuote`, via `fxQuoteCallback`, via the race case (`fxTransfer.determiningTransferId` present, FX-quote state absent), domestic (nothing cached), and domestic-despite-`fxTransfer`-cached-without-`determiningTransferId`
- [x] Resolve whether FXTRANSFER should reach this discriminator at all (R-21) — no: FXTRANSFER never trigger-classifies in this codebase, so it never reaches this step; scoped to TRANSFER only
- [x] WIRED: `discriminateTransfer` is called from `pipeline.service.ts`'s `processEnvelope` for TRANSFER events, after the idempotency claim — see the Architecture section's "Pipeline wiring" note.

## Scripts

| Command                                          | Purpose                                                                                                       |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `npm run build`                                  | Compile TypeScript → `build/`                                                                                 |
| `npm start`                                      | Run the compiled build (`node -r dotenv/config build/index.js`)                                               |
| `npm test` / `npm run test:watch`                | Run the Jest suite (coverage enforced) / watch mode                                                           |
| `npm run lint` / `npm run fix`                   | Check / auto-fix lint & format issues                                                                         |
| `npm run curl:mtls` / `npm run curl:mtls:reject` | Manually verify the real mTLS handshake (needs a running server, see [Local Development](#local-development)) |
| `npm run clean`                                  | Remove `build/`, `node_modules/`, `coverage/`, lockfile                                                       |
