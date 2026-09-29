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
envelope validation (US-PPA-03), and the full US-PPA-05/06/07/08/09/10/11/12/13
chain — classification, correlation, domestic/cross-border discrimination,
translation, local schema validation, and the real send to TMS — wired into
one real pipeline stage (`pipeline.service.ts`) that runs fire-and-forget
after every ack, and is reused by the startup sweep. US-PPA-04's idempotency
check-and-set is claimed immediately around the real send (`dispatch.service.ts`),
matching FSD §6.6's framing of it as a sent-message dedup set, not a
decided-to-process flag. US-PPA-13's dispatch includes the retry/backoff/
jitter policy, the PPA→TMS circuit breaker (wired into the same 503 gate
US-PPA-02 uses for ValKey/write-ahead-store outages), the pacs.008 post-send
identifier write-back US-PPA-11 depends on, and the pacs.002-is-terminal
ValKey state clear (FSD §6.4.4). US-PPA-15 (Epic 10) is also done: a generic
DLQ-write alert, `isoMessageType` on every dead-lettered row, and a real
operator-triggered replay path — its own listener (`clients/operator.ts`,
`POST /dlq/:id/:msgType/replay`), its own `replay-of` audit trail, and a 90-day
retention purge. Building it surfaced and fixed a real pre-existing bug in
the startup sweep too (see that story's own addendum below for what it was).
US-PPA-16 is also done: an in-process ValKey TTL-expiry monitor that parks
at-risk, in-progress legs to a new `parked_correlation` table ahead of
expiry, a late-arrival lookup against that store for a pacs.002 trigger
whose live correlation state has already lapsed, and — the real gap this
story closed — `handlePacs002` now refuses to build/send a pacs.002 at all
when identity resolves nowhere (live cache or parked store), dead-lettering
instead of the blank-`OrgnlInstrId`/`OrgnlEndToEndId` send it used to do
(R-04's "never synthesize" prohibition). US-PPA-17 completes the picture:
that same identity-unresolved case now holds and bounded-retries before
giving up (reusing the PPA→TMS retry budget), and a fulfil that arrived
before its prepare and got held is automatically reconciled — replayed,
no operator action needed — the moment the late prepare's own pacs.008
send succeeds.

**A real data-integrity bug found and fixed in review, after US-PPA-17
first shipped:** `write_ahead` was keyed on envelope `id` alone, but every
event type's request and callback share that same `id` — so whichever leg
landed second silently overwrote the first leg's `envelope` while leaving
its `status`/`error` untouched, a genuinely corrupted record (not just a
display issue — a replay could reprocess the wrong envelope, and a crash
before either leg finished could lose the first leg's content outright).
Fixed by keying `write_ahead` on `(id, msgType)` instead — every acked
event now gets its own row, matching US-PPA-04's own `{id}:{isoMessageType}`
idempotency-key precedent. This also let the entire US-PPA-17 held-fulfil
workaround (a synthetic parking row) be deleted outright, since a
dead-lettered fulfil now already lives at its own untouchable row — and
closed a smaller crash-durability gap in the reconciliation path as a
structural side effect, not a separate patch. See that story's own
addendum below for the full trace. The operator-replay API changed shape
as a result: `POST /dlq/:id/:msgType/replay`, not `POST /dlq/:id/replay`.

See [Todos](#todos) for the exact per-story breakdown, including what's
intentionally deferred and why.

**The "Auth-lib → Auth-service → Keycloak" bearer-token chain (FSD §6.6) is
now real, not deferred:** `auth.service.ts` logs in against a real, locally
deployed `auth-service` (`POST /v1/auth/login`), caches the returned Tazama
JWT, and proactively refreshes it ahead of its own `exp` claim. Verified
against the actual `auth-service`/`tms-service`/Keycloak stack in
`../deploy/` (sibling to this repo) — see `deploy/README.md` for that setup.
One real finding from that verification: our own pinned pacs.002 schema
(US-PPA-12) matched the live TMS's own validation exactly, with zero changes
needed. Retry/circuit-breaker numeric defaults (attempts, backoff, failure
threshold, reset interval) are still flagged placeholders, fully
configurable via env, pending FSD Open Item #1/R-31's real confirmation.

**Message mapping status:** four Tazama messages are built from a payment.
All four — pacs.002, pacs.008, pain.001 and pain.013 — now validate and
dispatch end to end, as of the cross-cutting "Complete the pain.001 /
pain.013 Field Mapping" pass (see Todos), whose four open field-mapping
questions were all settled by the FSD owner and implemented:

- `EqvtAmt` for a quote with no FX leg: rather than defaulting it to a
  fabricated rate of 1, a QUOTE trigger with no cached FX-quote state is
  now discriminated as domestic and discarded before mapping —
  `discriminateQuote` in `discrimination.service.ts`, mirroring
  `discriminateTransfer`'s existing shape, counted by
  `ppa_domestic_quote_discarded_total`.
- `ChrgBr`: defaults to `SLEV` on pain.001 (the payee's stated value only
  ever arrives later, on the callback); on pain.013 it uses the
  callback's extension value when present, and also defaults to `SLEV`
  when it's missing — but that case is logged and flagged degraded, since
  a pain.013 lacking it is an anomaly, not the expected case pain.001 is.
- `Dbtr.MddlNm` for a payer with no middle name, and the payee's
  `MrchntClssfctnCd` when the quote carries none: both default to the
  `BLANK` sentinel, matching the pattern already used elsewhere for an
  absent name part.

Every QUOTE request that carries a genuine FX leg now reaches TMS as
pain.001 and pain.013 both; one with no FX leg is discarded, by design,
not dead-lettered.

That pass was verified only against the FSD §7 worked example and the
synthetic `ingress-examples.ts` fixtures, both of which happen to carry
every optional field the mapping reads. `samples/mla-to-ppa-event-envelopes.md`
(five real DRPP Kafka captures) showed real traffic still dead-lettering
on further fields with no confirmed mapping or fallback actually wired up,
several of them already documented in `markdowns/03_pacs008_mapping.md` -
see that section's own addendum under Todos for the fixes (`Purp.Cd` for
`TRANSFER`/`BUSINESS`, `SttlmInf`/`ChrgBr`/`RmtInf` fallbacks on pacs.008,
`Dbtr.Nm` falling back to `payer.name` then the payer's own MSISDN when
`complexName` can't be decomposed or is absent entirely, and `pacs.002`'s
`TxSts`/`AccptncDtTm` reading the real ISO-egress callback shape). That
addendum's own regression tests were then confirmed against a full replay
of all 40 real envelopes from a re-exported copy of the same doc carrying
complete `ilpPacket` bytes - every one now reaches TMS.

## Architecture

```
src/
├── index.ts                 # Entrypoint - boot/shutdown lifecycle
├── config.ts                # Typed env config, resolved once at boot
├── logger.ts                # pino-backed logging wrapper
├── router.ts                # Route registration + handlers
├── clients/
│   ├── fastify.ts           # Plain-HTTP ingress server (mTLS terminated at Nginx, in front of it), ajv validation, swagger
│   ├── postgres.ts          # Write-ahead/DLQ store connection (pg.Pool)
│   ├── cache.ts             # ValKey: reachability probe, correlation merge, quote-id-map, state clear
│   ├── tms.ts                # US-PPA-13: one PPA->TMS POST attempt (mTLS via undici Agent), real network - istanbul-ignored, injectable for tests
│   ├── metrics-server.ts    # Prometheus scrape endpoint - separate listener, no mTLS
│   └── operator.ts          # US-PPA-15: operator-replay listener - separate plain-HTTP listener, POST /dlq/:id/:msgType/replay
├── services/
│   ├── health.service.ts          # Liveness/readiness logic
│   ├── write-ahead.service.ts     # Persist, resolve, dead-letter, startup sweep, US-PPA-15's replay + DLQ purge scheduler
│   ├── audit-log.service.ts       # US-PPA-15's replay-of audit trail
│   ├── parked-correlation.service.ts # US-PPA-16: park/get/delete a leg's TransactionState snapshot (parked_correlation table)
│   ├── correlation-park.service.ts   # US-PPA-16: ValKey TTL-expiry scan + park scheduler, on top of parked-correlation.service.ts
│   ├── classification.service.ts  # Trigger + cacheable-content classification, anchor extraction (US-PPA-05)
│   ├── correlation.service.ts     # Anchor resolution (incl. quote-id-map lookup) + cache-merge orchestration (US-PPA-05/06)
│   ├── idempotency.service.ts     # US-PPA-04's atomic check-and-set, claimed/released around the real send (US-PPA-13)
│   ├── discrimination.service.ts  # US-PPA-07: domestic vs. cross-border, silent discard
│   ├── metrics.service.ts         # Prometheus counters/gauges (prom-client) - domestic-discard, local-validation-failed, circuit-breaker state
│   ├── ilp.service.ts             # US-PPA-10: real ILP v4 packet decode (ilp-packet)
│   ├── translation.service.ts     # US-PPA-10/11: pacs.008/pacs.002 field mapping + all four messages' MsgId/CreDtTm pins (re-exports the quote-stage builders)
│   ├── quote-translation.service.ts # US-PPA-08/09: pain.001/pain.013 field mapping - the shared payer/payee/amount blocks + both builders
│   ├── translation-helpers.ts     # Message-agnostic readers + party/account builders shared by both translation modules
│   ├── validation.service.ts      # US-PPA-12: local validation against pinned Tazama ajv schemas + pacs.008 field-completeness check
│   ├── auth.service.ts            # US-PPA-13: real bearer-token fetch against auth-service (POST /v1/auth/login), cached + proactively refreshed
│   ├── circuit-breaker.service.ts # US-PPA-13: PPA->TMS circuit breaker state machine (closed/open/half-open)
│   ├── backoff.ts                 # Shared exponential-backoff-with-jitter formula (US-PPA-13's dispatch retry + US-PPA-17's hold-and-retry)
│   ├── dispatch.service.ts        # US-PPA-13: claim + retry/backoff/jitter + breaker + success/failure side effects
│   └── pipeline.service.ts        # Composes US-PPA-05/06/07/08/09/10/11/12/13 into one real post-ack stage
├── interfaces/               # Shared TypeScript types, one file per domain
└── schemas/
    ├── tms/                   # Pinned Tazama ajv schemas (US-PPA-12), vendored verbatim from tms-service
    ├── ingress-examples.ts    # Real FSD §7 corridor-capture envelopes - feeds both Swagger examples and the Postman collection
    ├── operator-routes.ts     # US-PPA-15/17: the operator-replay route's Fastify schema (params validation + response shapes) - not Swagger-exposed, see "API Documentation & Testing Tools"
    └── ...                    # JSON Schema (envelope) + OpenAPI route schemas + DDL

postman/                       # Postman collection + its generator script (see "API Documentation & Testing Tools" below)
```

**Ingress (US-PPA-01, revised):** four per-action POST endpoints
(`/QUOTES`, `/FXQUOTES`, `/TRANSFERS`, `/FXTRANSFERS`) plus `/health/live`
and `/health/ready`. Originally this listener ran its own mutual TLS
(`requestCert` + `rejectUnauthorized`), per US-PPA-01's own text — but that
turned out to be an architectural oversight once Nginx sat in front of PPA
on the same path both MLA's traffic and its health checks use: MLA reaches
PPA only via Nginx, both in the same environment, so terminating mTLS a
second time behind Nginx added no real boundary (anything that can't reach
Nginx can't reach PPA either) while actively breaking health checks, since
MLA's own probes generally can't present a client certificate through a
proxy hop. **Fix:** mTLS now terminates at Nginx alone; PPA's ingress is
plain HTTP, and PPA's own port must be reachable only from Nginx (network
segmentation, not application code — same posture the metrics listener
already used). Each endpoint accepts both legs of its event type (request
and callback), distinguished by the envelope's `msgType`, not by a separate
endpoint per leg. Swagger UI is mounted at `/documentation`, and the old
`DOCS_INSECURE_HTTP` escape hatch (needed only because Swagger UI couldn't
present a client cert) is gone along with the mTLS it existed to bypass.
PPA's _outbound_ mTLS to TMS is an unrelated trust domain and is
unaffected — see its own section below. The separate operator-replay
listener followed the same reasoning shortly after and dropped its own
inbound mTLS too — see its Todos addendum for why.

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
plain HTTP, deliberately not a route on the ingress Fastify instance.
CCH's confirmed monitoring stack is Prometheus/Grafana/Loki/Tempo/Mimir
(System Deployment IDD §10); Prometheus scrapes over the cluster-internal
network, never through Nginx, so this listener relies on network
segmentation rather than a cert check — the ingress listener itself now
follows the same posture (see "Ingress (US-PPA-01, revised)" above).
Verified against a real container: confirmed listening, confirmed serving
real Prometheus exposition format, confirmed the main ingress port has no
`/metrics` route (a genuinely separate instance, not just a separate path).

**Startup sweep (addendum to US-PPA-02):** on boot, PPA finds any `pending`
write-ahead entries left over from a crash (PPA died after acking MLA but
before finishing processing) and auto-resumes them, bounded by a retry
budget (`WRITE_AHEAD_MAX_ATTEMPTS`) before falling to the DLQ. This is
distinct from US-PPA-15's _manual_ DLQ replay, which is for entries that are
genuinely broken, not merely crash-orphaned.

**Pipeline wiring (composes US-PPA-05/06/07/08/09/10/11/12/13):** `pipeline.service.ts`'s
`processEnvelope` is the one real post-persist stage, shared by both live
traffic and the startup sweep's `reprocess` hook: correlate/merge (US-PPA-06) →
classify the trigger (US-PPA-05) → domestic/cross-border discrimination for
TRANSFER (US-PPA-07) → field-mapping for whichever message type the trigger
produces (pain.001/pain.013/pacs.008/pacs.002 — US-PPA-08/09/10/11) → local
validation against the pinned Tazama schema, plus the pacs.008
field-completeness check (US-PPA-12) → real dispatch to TMS (US-PPA-13). One
handler per `{eventType, msgType}` pair (`resolveTranslationHandler`), each
owning its own terminal outcome end to end. US-PPA-04's idempotency claim is
claimed (and released on failure) immediately around the real send, inside
`dispatch.service.ts`'s `dispatchToTms` — see the US-PPA-04 Todos addendum
below for why it doesn't live earlier in the pipeline. Every outcome now
resolves or dead-letters the write-ahead entry: a local-validation failure
is a genuine, immediate dead-letter (`LOCAL_VALIDATION_FAILED`) - it would
fail identically on every retry; a TMS 4xx or exhausted 5xx/timeout retries
is also a genuine dead-letter (`TMS_CLIENT_ERROR`/`TMS_DELIVERY_FAILED`); a
successful send resolves the entry, and - for pacs.008/pacs.002 specifically

- writes the identifier back / clears the leg's ValKey state per the AC. The
  one case still left `pending` on purpose is the PPA→TMS circuit breaker
  being open at send time - neither claimed nor attempted, so the startup
  sweep naturally retries it once the breaker allows new sends again.

Called from `router.ts` **fire-and-forget, after** the 200 ack — a deliberate
choice, not a default: MLA already has its ack, and the FSD's own async design
(§6.3 step 2) doesn't expect the ack to wait on this. A failure here isn't
lost — the entry stays `pending` and is picked up by the startup sweep on next
restart, via the exact same `processEnvelope` function.

## Configuration

All configuration is environment-driven (`src/config.ts`), resolved once at
boot; a missing _required_ variable fails startup rather than failing at
first use. Copy `.env.template` to `.env` and adjust for local development.

| Variable                                             | Default                                                | Purpose                                                                                                              |
| ---------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `FUNCTION_NAME`                                      | `payment-platform-adaptor`                             | Logger service name                                                                                                  |
| `NODE_ENV`                                           | `dev`                                                  | `dev`/`test`/`production`                                                                                            |
| `HOST` / `PORT`                                      | `0.0.0.0` / `3002`                                     | Bind address — plain HTTP; restrict externally to Nginx only (see Ingress above)                                     |
| `LOG_LEVEL` / `LOG_PRETTY`                           | `info` / `false`                                       | pino logging                                                                                                         |
| `PG_HOST`/`PORT`/`USER`/`PASSWORD`/`DATABASE`        | `localhost`/`5432`/`ppa`/`ppa`/`ppa`                   | Write-ahead/DLQ store (PostgreSQL)                                                                                   |
| `PG_SSL`                                             | `false`                                                | Enable TLS to Postgres                                                                                               |
| `PG_POOL_MAX`                                        | `10`                                                   | Connection pool size                                                                                                 |
| `WRITE_AHEAD_MAX_ATTEMPTS`                           | `3`                                                    | Startup sweep's auto-resume budget before dead-lettering                                                             |
| `CACHE_HOST`/`PORT`/`PASSWORD`/`DB`                  | `localhost`/`6379`/-/`0`                               | ValKey — correlation cache (US-PPA-05/06)                                                                            |
| `CACHE_CORRELATION_TTL_SECONDS`                      | `300`                                                  | Correlation-state TTL (static default, not the FSD's real formula — see below)                                       |
| `CACHE_PARK_THRESHOLD_SECONDS`                       | `30`                                                   | US-PPA-16: park an in-progress leg when its ValKey TTL drops to/below this many seconds                              |
| `CACHE_PARK_SCAN_INTERVAL_MS`                        | `10000`                                                | US-PPA-16: how often the TTL-expiry monitor scans for at-risk legs                                                   |
| `METRICS_HOST`/`METRICS_PORT`                        | `0.0.0.0`/`9464`                                       | Prometheus scrape endpoint — separate listener, no mTLS                                                              |
| `TMS_BASE_URL`                                       | `https://localhost:9443`                               | US-PPA-13: Tazama TMS base URL PPA dispatches assembled messages to                                                  |
| `TMS_MTLS_CERT_PATH`/`_KEY_PATH`/`_CA_PATH`          | `certs/ppa-client.{crt,key}`/`certs/tms-server-ca.crt` | PPA's own _outbound_ mTLS identity when calling TMS — the only mTLS PPA itself still runs                            |
| `TMS_TIMEOUT_MS`                                     | `5000`                                                 | Per-attempt request timeout                                                                                          |
| `TMS_RETRY_MAX_ATTEMPTS`/`_BASE_DELAY_MS`            | `3`/`1000`                                             | PPA→TMS send retry/backoff — placeholder numbers pending FSD Open Item #1/R-31                                       |
| `TMS_BREAKER_FAILURE_THRESHOLD`/`_RESET_INTERVAL_MS` | `5`/`30000`                                            | PPA→TMS circuit breaker trip threshold / half-open re-probe interval                                                 |
| `TMS_AUTH_LOGIN_URL`/`_USERNAME`/`_PASSWORD`         | -                                                      | auth-service login (FSD §6.6) — PPA's real bearer-token chain, not talking to Keycloak directly                      |
| `TMS_AUTH_FALLBACK_TTL_MS`                           | `300000`                                               | Defensive-only fallback if the issued token's own `exp` claim can't be decoded                                       |
| `OPERATOR_HOST`/`OPERATOR_PORT`                      | `0.0.0.0`/`3010`                                       | US-PPA-15: operator-replay listener bind address — plain HTTP; restrict externally to trusted operator tooling only  |
| `DLQ_RETENTION_DAYS`/`DLQ_PURGE_INTERVAL_MS`         | `90`/`86400000`                                        | US-PPA-15 AC's 90-day DLQ retention — also governs `parked_correlation`'s retention (US-PPA-16), one policy for both |

## Local Development

```bash
npm install
cp .env.template .env      # adjust paths/credentials as needed
npm run build
npm start
```

There is no `npm run dev` (no live-reload script yet) — `build` then `start`
is the only supported local run path today.

**Browsing `/documentation`:** the ingress is plain HTTP (mTLS terminates
at Nginx, in front of PPA — see "Ingress (US-PPA-01, revised)" above), so
just hit `http://localhost:3000/documentation` directly. No client cert, no
escape-hatch env var needed.

**Smoke-testing the ingress:**

```bash
npm run curl:health   # GET /health/live - expect 200
```

## API Documentation & Testing Tools

**Swagger examples:** each of the four ingress endpoints' `/documentation`
entry carries two real request-body examples (request leg + callback leg),
selectable from Swagger UI's example dropdown — not invented payloads, the
FSD §7 corridor capture (DRPP-GP-01) verbatim, the same fixtures
`translation.service.test.ts` verifies field-by-field. Source of truth:
`src/schemas/ingress-examples.ts`.

**Operator-replay route schema:** `POST /dlq/:id/:msgType/replay`
(`clients/operator.ts`) carries a full Fastify route schema
(`src/schemas/operator-routes.ts`) — real `params` validation, plus every
response shape (`200`/`404`/`409`/`503`) documented in code. This listener
is _not_ on Swagger UI: operators, not external integrators, are the
audience, and it isn't reachable from outside trusted operator tooling in
the first place (network segmentation, not mTLS — neither inbound listener
runs its own any more, see "Ingress (US-PPA-01, revised)" above and its
own Todos addendum), so a browsable page isn't the right fit here — the
schema file itself is the reference.

**Postman collection:** `postman/cch-ppa.postman_collection.json` — import
directly into Postman. Three groups: PPA's own health/ingress endpoints;
the local Tazama test stack (`../deploy`, US-PPA-13) — a login request that
auto-captures the returned token into a collection variable
(`{{tazamaToken}}`), and a sample `POST /v1/evaluate/iso20022/pacs.002.001.12`
that reuses it; and the operator-replay endpoint (`{{operatorBaseUrl}}`,
`{{dlqReplayId}}`/`{{dlqReplayMsgType}}` collection variables) — plain HTTP
now, no client certificate needed (see its Todos addendum above for why).
Set `tazamaUsername`/`tazamaPassword` (collection
variables) to a real local-stack user before running Login. Regenerate
after changing `ingress-examples.ts` or the operator route:

```bash
npm run postman:generate
```

This reads from `build/`, not `src/` — it rebuilds first, so the collection
can never silently drift from what Swagger shows or what the tests verify.

## Docker / Deployment

`docker-compose.yml` runs the full local stack: `ppa`, `postgres` (the
write-ahead/DLQ store), and `valkey`. Certs are bind-mounted from `./certs`
read-only, never baked into the image — `Dockerfile`'s final stage only
copies `build/` and `node_modules`, and `.dockerignore` excludes `certs/`.
Three ports are published: `PORT` (ingress, default 3000), `METRICS_PORT`
(Prometheus, default 9464), and `OPERATOR_PORT` (US-PPA-15 operator-replay,
default 3010) — found missing entirely during that pass (the container
booted the operator listener fine internally, but nothing outside the
container could reach it) and fixed alongside its env vars. The `./certs`
mount is now only for PPA's outbound mTLS to TMS — neither inbound
listener uses it any more (see "Ingress (US-PPA-01, revised)" above and
the operator listener's own Todos addendum).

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
- [x] Added real Swagger request-body examples (two per endpoint: request leg + callback leg) — the FSD §7 corridor capture verbatim, not invented, selectable from Swagger UI's example dropdown; source of truth `src/schemas/ingress-examples.ts`. Started a Postman collection alongside it (`postman/`), generated from the same fixtures so it can't drift — see the "API Documentation & Testing Tools" section above
- [x] ~~DEFERRED: mTLS handshake test~~ — moot, see the addendum below: the ingress no longer runs its own mTLS handshake at all.

#### Addendum — Ingress mTLS Moved to Nginx (Architectural Revision)

Real deployment shape turned out to be MLA → Nginx → PPA, both PPA and Nginx in the same environment — not MLA reaching PPA's own TLS listener directly, which is what US-PPA-01's "exactly one allow-listed certificate" design assumed. Running PPA's own mTLS handshake behind Nginx added no real boundary (anything that can't reach Nginx can't reach PPA either) while actively breaking `/health/live`/`/health/ready`: MLA's own health probes generally can't present a client certificate through a proxy hop, so the two designs were in direct conflict on the same path.

**Fix:** mTLS now terminates at Nginx alone. PPA's own ingress (`clients/fastify.ts`) is plain HTTP; PPA's port must be reachable only from Nginx, enforced by network segmentation, not application code — the same posture the metrics listener already used, for the same underlying reason (an internal-only caller behind the real trust boundary). PPA's _outbound_ mTLS to TMS (US-PPA-13) is an unrelated trust domain and is unaffected. The operator-replay listener (US-PPA-15) followed the same reasoning shortly after and also dropped its own inbound mTLS — see its own Todos addendum below for why that one applied too, despite not sitting on MLA's path.

- [x] Removed the ingress `https`/mTLS options from `initializeFastifyClient` (`clients/fastify.ts`) — now builds and serves a plain-HTTP app, same as every test already exercised via `inject()`
- [x] Removed the now-dead `DOCS_INSECURE_HTTP` escape hatch entirely (`config.ts`, `interfaces/config.ts`) — it existed only to let Swagger UI bypass the ingress's own mTLS, which no longer exists to bypass
- [x] Removed the ingress's inbound `MtlsConfig` type and its `MTLS_CERT_PATH`/`_KEY_PATH`/`_CA_PATH` env vars entirely (`config.ts`, `interfaces/config.ts`) — no other listener needed that shape by the time the operator-replay listener's own mTLS was removed too (see its Todos addendum)
- [x] Updated `docker-compose.yml`, `.env`/`.env.template`, and `npm run curl:mtls`/`curl:mtls:reject` (now `npm run curl:health`, a plain-HTTP smoke check) accordingly
- [x] Updated every doc comment that justified the old design (`clients/fastify.ts`, `interfaces/config.ts`'s `MtlsConfig`/`MetricsConfig`/`OperatorConfig`, `schemas/operator-routes.ts`) to describe the current one, rather than leaving them to describe a boundary that no longer exists
- [x] Removed the now-untestable `DOCS_INSECURE_HTTP` boot-guard tests from `config.test.ts`; full verification loop (`tsc`, `eslint`, `prettier`, Jest) re-run clean
- [ ] 🚩 Operational, not code: PPA's container/service must actually be firewalled to Nginx-only in every real environment (dev, staging, prod) — this revision removes the application-layer check that used to (partially) stand in for that; the network-layer restriction is the only thing left enforcing it. Confirm with whoever owns the Nginx/ingress deployment config.
- [ ] 🚩 Not verified in this pass: whether Nginx's own mTLS config (cert/CA files, `ssl_verify_client`) already exists — this revision only removes PPA's now-conflicting duplicate, it doesn't add or confirm the Nginx side.

### US-PPA-02 — Write-Ahead Persist Before Acknowledging MLA

- [x] Implement the step-1 reachability check ahead of any other processing (write-ahead store only — see 🚩 below)
- [x] Implement the atomic write-ahead persist and the durable-ack gate before returning 200
- [x] Implement the write-ahead entry's lifecycle (`resolveWriteAhead`/`markWriteAheadFailed` — clear on success, mark failed on dead-letter). At the time this story landed, nothing called these yet (no pipeline existed to reach step 9 or dead-letter from); Epic 7 (US-PPA-05 through US-PPA-17) now calls both from every real terminal outcome in `pipeline.service.ts`.
- [x] Write tests (Jest) covering: reachable, unreachable, a write failure after a successful reachability check (`__tests__/router.test.ts`, `__tests__/write-ahead.service.test.ts`) — against `pg-mem`, not a real Postgres
- [x] Write-ahead store technology confirmed: **PostgreSQL** (FSD §4.7's hosting-location decision has landed). Schema in `src/schemas/write-ahead.ts`; sizing against peak TPS (125) not yet load-tested.
- [x] Step-1 gate now also checks ValKey reachability (`src/clients/cache.ts`, ioredis) — 503 if either it or the write-ahead store is unreachable. `/health/ready` still deliberately excludes ValKey, per the FSD's shared-dependency reasoning.
- [x] RESOLVED (US-PPA-13): step-1 gate now also checks the PPA→TMS circuit breaker (`isTmsCircuitOpen`) — 503 while tripped, same reasoning as the ValKey/write-ahead-store checks above.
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
- [x] RESOLVED (Epic 7, US-PPA-05 through US-PPA-17): `reprocess` is now the real `processEnvelope` (`index.ts`'s `sweepPendingEntries(processEnvelope)`), not a stub — a crash-orphaned `pending` entry genuinely resumes through the full validate/correlate/translate/send-to-TMS pipeline on restart, not just converging to the DLQ after 3 attempts. The sweep's own success/failure inference was itself found and fixed mid-way (see US-PPA-15's addendum below) once this real pipeline existed to expose the bug.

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
- [x] WIRED (partial — see addendum below): `classifyTrigger` is called from `pipeline.service.ts`'s `processEnvelope`, the real post-ack stage shared by `router.ts` (fire-and-forget) and the startup sweep's `reprocess` hook. `claimTriggerOnce` itself is deliberately **not** called from there — see below.
- [ ] 🚩 DEFERRED: confirming with the Mojaloop Partner whether conflicting terminal states can actually occur on COMESA's DRPP — external/upstream confirmation, not resolvable from this repo

**Addendum — claim ordering vs. crash recovery.** `claimTriggerOnce` was initially wired into `pipeline.service.ts` right after `classifyTrigger`, before any translation existed. That's wrong: FSD §6.6 frames this set as existing "to avoid inserting duplicate transaction history into Tazama's graph" on a resend — i.e. the claim should represent a message actually having been **sent**, not a decision to process one. Claiming this early meant a crash between the claim and the (still nonexistent) send would leave the entry `pending`; the startup sweep's retry would then find the pair already claimed — indistinguishable from a genuine duplicate — and silently mark the entry `completed` with no message ever sent. No DLQ entry, no alert, transaction lost.

Fixed by moving the call site: `claimTriggerOnce` is no longer invoked from `pipeline.service.ts` at all. As of US-PPA-13 it's claimed (and, on a 4xx or exhausted-retries failure, released via the new `releaseTriggerClaim`) immediately around the real TMS send, inside `dispatch.service.ts`'s `dispatchToTms`. `idempotency.service.ts`'s own function and tests were unaffected by the original move; the new `releaseTriggerClaim` function and its own tests came with US-PPA-13. See `pipeline.service.ts`'s doc comment for the full reasoning.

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
- [x] WIRED: `correlateEvent` is called from `pipeline.service.ts`'s `processEnvelope` — see the Architecture section's "Pipeline wiring" note. Routing to a trigger's translation story (US-PPA-08/09/10/11) was the Epic 7 wall at the time this story landed; that wall is gone now (Epic 7 is fully built), so a genuine trigger routes all the way through translation/validation/dispatch, not left `pending`.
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
- [x] WIRED: `discriminateTransfer` is called from `pipeline.service.ts`'s `processEnvelope` for TRANSFER events, after trigger classification — see the Architecture section's "Pipeline wiring" note.

### US-PPA-08 — Translate Quote Request to pain.001.001.11

Scoped to mapping + same-step cache-write for this story's own pass — local schema validation (US-PPA-12) and the TMS send (US-PPA-13) landed in later passes and are now both wired in after this mapping (see those stories' own Todos). `GrpHdr.MsgId`/`CreDtTm` pin into the existing correlation cache (`TransactionState`) rather than a separate store, reusing US-PPA-05/06's TTL and lifecycle as-is.

This story is what first surfaced the US-PPA-04 claim-ordering issue (see that story's addendum above) — pain.001 is the first real work done past trigger classification, so it's the first thing that would have exercised the crash-recovery gap. Fixed at the US-PPA-04 level before this story's own logic was built on top of it.

- [x] Implement the pain.001 field-mapping — `src/services/translation.service.ts`'s `buildPain001`: payer identity (`personalInfo.complexName`/`dateOfBirth`) → `Dbtr`/`InitgPty`; amount/amountType → `Amt.InstdAmt`; cached FXQUOTE **callback** (agreed rate, both amounts known — see addendum below) → `Amt.EqvtAmt.{Amt, CcyOfTrf, XchgRateInf}`; `quoteId` → `PmtInfId`; `transactionId` → `PmtId.EndToEndId` (no `PmtId.InstrId` on this message, R-20)
- [x] Implement the `Cdtr.Nm` → payee-MSISDN fallback (FSD Open Item #4 — confirmed correct behaviour, not a gap) — `resolveCreditorName`
- [x] Generate and pin `GrpHdr.MsgId` (ULID, via the `ulid` package) + `GrpHdr.CreDtTm` at first assembly into the correlation cache (`TransactionState.pain001Pin`); reuse verbatim on retry, never regenerate (FSD §6.5.4) — `resolvePain001Pin`
- [x] Same-step cache write: already satisfied by US-PPA-06's existing behaviour — `classifyCacheable` caches the QUOTE request's **whole body** under `state.quote` (not a curated subset), so payer identity/`transactionType`/`note` are already available to US-PPA-10 without new code
- [ ] 🚩 R-13 (unconfirmed): `Amt.InstdAmt`'s correct source for `amountType: RECEIVE` is unconfirmed against the FSD. Implemented for the request's own `amount` field regardless of `amountType` for now (matches the SEND case verified against FSD §7); RECEIVE correctness unconfirmed, not guessed further
- [x] ~~🚩 Field-direction flag (new, unconfirmed): `EqvtAmt.CcyOfTrf`/`XchgRateInf.UnitCcy` are a best-effort ISO 20022 reading — no full worked pain.001 JSON sample exists in the FSD to verify direction against (unlike pacs.008's §7 sample). Worth confirming once US-PPA-12's real schema validation or a Tazama-side worked example is available. See `translation.service.ts`'s `buildEqvtAmt` doc comment~~ — RESOLVED in the cross-cutting pain mapping pass: the FSD's validated worked sample settled it (`InstdAmt` = FX source, `EqvtAmt` = target, `UnitCcy` = source currency) - the mapper had it inverted
- [x] Wired into `pipeline.service.ts`: the QUOTE-request branch calls `resolvePain001Pin` + `buildPain001`, then (as of US-PPA-12/13) local validation and the real TMS send
- [x] Write tests (Jest) — `translation.service.test.ts`: full field mapping against FSD §7's worked example (DRPP-GP-01) with exact numbers, the MSISDN fallback, `MsgId`/`CreDtTm` pin-and-reuse-on-retry, FXQUOTE-callback-present vs. request-only vs. absent, and the FX-linkage-present-but-no-callback degraded/audit-log case
- [x] RESOLVED (US-PPA-12/13): validation and send-to-TMS are now both wired in past this mapping - see those stories' own Todos. One real consequence: this message isn't schema-complete (next bullet), so today's real pain.001 output dead-letters at the validation step rather than reaching TMS - a genuine, already-known gap being surfaced correctly, not new breakage
- [x] ~~🚩 Not schema-complete (deliberate): `Pain001Message` (`src/interfaces/translation.ts`) only carries the fields this story's AC names. Tazama's real pain.001 schema requires more (`PmtMtd`, `ReqdAdvcTp`, `ReqdExctnDt`, `ChrgBr`, `PmtTpInf`, `RgltryRptg`, `SplmtryData`, full `DbtrAcct`/`DbtrAgt`/`CdtrAgt`/`CdtrAcct` identifiers, among others) — left out rather than filled with invented values; US-PPA-12's validation pass should surface the true remaining gap, not a guess made here~~ — RESOLVED in the cross-cutting pain mapping pass - only four decision-blocked fields remain, listed there

**Addendum — `EqvtAmt` sources from the FXQUOTE callback, not the request.** The FX quote request (`POST /fxQuotes`) body carries `sourceAmount` but only the _currency_ of `targetAmount` — the agreed amount on both sides is only known once the FXP responds (FSD §7: "targetAmount has no amount yet; only the currency is known at request time"). `buildEqvtAmt` reads `state.fxQuoteCallback`, not `state.fxQuote`, for that reason — using the request alone would either omit `EqvtAmt` (undercounting genuine FX cases) or, worse, silently produce a `targetAmount` of zero.

### US-PPA-09 — Translate Quote Callback to pain.013.001.09

- [x] Implement the pain.013 field-mapping — `buildPain013`: `payeeReceiveAmount`/`payeeFspFee`/`payeeFspCommission` (when present) → `CdtTrfTxInf.SplmtryData.Envlp.Doc.{PyeeRcvAmt, PyeeFinSvcsPrvdrFee, PyeeFinSvcsPrvdrComssn}`; `expiration` → `PmtInf.XpryDt.DtTm`
- [x] Implement `ChrgBr` sourcing — `resolveChrgBr`: not a flat field on the callback body; read from `extensionList.extension` (key `CdtTrfTxInf.ChrgBr`). Absent when the key isn't present, not defaulted to a guessed value (e.g. `DEBT`)
- [x] `GrpHdr.MsgId`/`CreDtTm`: PPA-generated and pinned via the same `resolvePin` mechanism as pain.001 (factored into one shared helper, keyed by message type) — never copied from the callback's `extensionList`, even though one is present on the wire
- [x] `XchgRateInf` correctly absent from pain.013 (no such element in Tazama's schema, and `Pain013Message`'s own type has no field for it) — not carried through even when cached FX data exists
- [x] Same-step cache write: already satisfied by existing US-PPA-06 behaviour, same as US-PPA-08 — `classifyCacheable` already caches the QUOTE callback's whole body under `state.quoteCallback`
- [x] Wired into `pipeline.service.ts`'s QUOTE-callback branch, same as US-PPA-08, now including local validation (US-PPA-12) and the real TMS send (US-PPA-13)
- [x] Write tests (Jest) — `translation.service.test.ts`: field mapping against FSD §7's worked quote-callback example, the `extensionList` `ChrgBr` lookup (present and absent), `PyeeFinSvcsPrvdrComssn`'s presence being conditional, and `MsgId`/`CreDtTm` pin-and-reuse independent of `pain001Pin`
- [ ] 🚩 OUT OF SCOPE for this pass: the FSD §6.4.6 timeout-log/dual-flag behaviour (R-32) and the explicit "pain.013 is never synthesized" prohibition (R-04) — both are cross-cutting error-handling/audit concerns spanning multiple stories, not specific to pain.013's own field assembly; belong with a dedicated audit-log/error-handling pass, not built ad hoc here

### US-PPA-10 — Translate Transfer Prepare to pacs.008.001.10

- [x] Implement ILP packet decoding — new `src/services/ilp.service.ts`, backed by the real `ilp-packet` library, not a hand-rolled binary parser. Decodes the three-layer chain FSD §7 describes (base64url → binary ILP v4 Prepare → the packet's own `data` field, itself base64url again → the embedded JSON) — see its doc comment for why this exact chain can't be verified byte-for-byte against the FSD's own (truncated) sample, only round-trip-tested against a self-constructed packet (`ilp.service.test.ts`)
- [x] Implement the field-mapping table — `buildPacs008`, closer to schema-complete than pain.001/013 since this message has a full worked JSON sample (FSD §7) to build against directly, not just the AC's summary list: PREPARE event fields, cached Quote request/callback fields, cached FX-quote-callback fields, PPA-generated constants/sentinels (`RgltryRptg`, `Glctn: {0,0}`, `Cdtr`/payer-fallback `BirthDt: 1900-01-01`, `CityOfBirth: Unknown`, `CtryOfBirth: ZZ`)
- [x] `Cdtr`/`CdtrAcct` sourced from the decoded ILP packet's payee identity (R-30) — MSISDN only, not a name (see the addendum below on why, despite §7's own sample showing a name)
- [x] Agent identifiers via `FinInstnId.ClrSysMmbId.MmbId` — sourced directly from the prepare's own flat `payerFsp`/`payeeFsp` fields, not Mojaloop's `FinInstnId.Othr.Id` extension convention
- [x] Log (not silently accept) discrepancy between the ILP packet's advisory `transactionType.initiatorType` and the quote request's authoritative one — reproduces the exact conflict FSD §7's own worked example documents (BUSINESS vs. CONSUMER)
- [x] `Purp.Cd` resolution: only one `{scenario, initiatorType} → code` mapping is confirmed by the FSD (`TRANSFER`/`CONSUMER` → `MP2P`) — implemented as a small lookup table with that one entry; anything else is logged and left unmapped rather than guessed at a translation rule the FSD never states
- [ ] 🚩 Partial (not the full FSD §6.4.3 table): only two degraded cases are implemented explicitly — missing/undecodable `ilpPacket` (whole message degrades: no `transactionId`/payee identity) and no cached FX-quote callback (`InstdAmt`/`XchgRate` both omitted, matching pain.001's `EqvtAmt` pattern). Other rows of §6.4.3's table (e.g. quote callback never cached) aren't separately handled — fields from a missing cache source come back empty/absent naturally (the same `readString`/`readMoney` helpers already return `undefined` for absent sources), but no dedicated audit-log flag exists yet for each specific row
- [x] RESOLVED (US-PPA-13): the post-send correlation-state write (`transferId → {InstrId, EndToEndId}`) now happens for real, in `dispatch.service.ts`'s `dispatchToTms`, immediately after a successful pacs.008 send - see US-PPA-11/13's own Todos
- [x] Write tests (Jest) — `translation.service.test.ts` + `ilp.service.test.ts`: the full mapping checked field-by-field against FSD §7's worked pacs.008 JSON (including the documented initiatorType conflict), the ILP decode/round-trip and its failure path, the domestic-currency (no FX callback) case, and pin-and-reuse
- [ ] 🚩 OUT OF SCOPE for this pass: R-35's regression AC (asserting `EndToEndId`/`Dbtr`/`Cdtr`/`DbtrAcct`/`CdtrAcct` presence) and R-32's dual-flag extension — both are testing/audit refinements layered on top of the mapping itself, not the mapping's own correctness; the underlying mapping is covered by this story's own tests
- [x] Wired into `pipeline.service.ts`'s TRANSFER-request branch (after domestic/cross-border discrimination), narrowing the Epic 7 wall the same way US-PPA-08/09 did

**Addendum — `Cdtr.Nm`/`CdtrAcct.Nm` diverge from FSD §7's own worked sample.** That sample shows a real payee name ("Chikondi Banda") sourced from a `PUT /parties` capture — but the same document elsewhere flags that capture as not a real Kafka event this pipeline consumes at all (Open Item #4, confirmed no MSISDN-keyed party cache exists, §6.4.3/§6.4.4). No reliable payee-name source exists per that same open item, so both fields degrade to the payee's MSISDN (from the decoded ILP packet) instead — the identical pattern pain.001's `Cdtr.Nm` already uses. A known, deliberate deviation from the literal sample value, not a bug; flagged in `buildPacs008`'s own doc comment too.

### US-PPA-11 — Translate Final-State Event to pacs.002.001.12

- [x] Implement `TxSts` translation — `translateTxSts` (COMMITTED→ACSC, ABORTED→RJCT, RESERVED→ACSP; error callback→RJCT, checked before this is even reached) and the rest of the field mapping (`AccptncDtTm`, `InstgAgt`/`InstdAgt` from fspiop headers — direction reverses relative to pacs.008 — `ChrgsInf`)
- [x] Implement identifier resolution — `resolveOriginalIds`, against the cached pacs.008 mapping US-PPA-10 is meant to write
- [x] RESOLVED (US-PPA-13): `resolveOriginalIds` now has something genuine to resolve against in the live pipeline — `dispatchToTms` writes the real `transferId → {InstrId, EndToEndId}` mapping immediately after a successful pacs.008 send. Still comes back empty/logged for a leg whose pacs.008 hasn't succeeded yet (out-of-order arrival, pacs.008 still failing local validation, etc.) — that's the correct degraded behaviour, not a bug
- [x] `GrpHdr.MsgId`/`CreDtTm`: PPA-generated and pinned via the same shared `resolvePin` mechanism as pain.001/013/pacs.008, never copied from the fulfil's `extensionList.GrpHdr.MsgId` even though present on the wire (FSD §6.5.4 — the story correctly follows this over §6.4.3's contradicting table, R-11 is an FSD-owed fix, not a story issue)
- [x] Error-callback path: `TxSts = RJCT`, `ChrgsInf = []`, `AccptncDtTm` absent, error code/description logged only (no `StsRsnInf` field exists in Tazama's schema) — same `buildPacs002` handles both the fulfil and error-callback cases, matching `classifyTrigger`'s existing collapse of both onto TRANSFER+callback
- [x] Write tests (Jest) — `translation.service.test.ts`: full mapping against FSD §7's worked pacs.002 example, `COMMITTED`/`ABORTED`/`RESERVED` translation (`it.each`), an unrecognised-`transferState` case (omitted, not guessed), the error-callback path, and the empty-identifiers case when no `pacs008SentIds` is cached
- [x] Wired into `pipeline.service.ts`'s TRANSFER-callback branch, narrowing the Epic 7 wall the same way US-PPA-08/09/10 did
- [ ] 🚩 OUT OF SCOPE for this pass: the "never synthesize a pacs.002" prohibition (R-04, cross-cutting) and folding this story together with US-PPA-16 (R-34, a scoping decision for the story doc, not this codebase)

### US-PPA-12 — Validate Assembled Message Against Pinned Local Schema Before Send

- [x] Pinned the four real ajv schemas verbatim (byte-for-byte, not retyped) from `tms-service`, commit `a55683bb48908b59de3a96d64b5f30e428f837e7` (latest commit touching `src/schemas` on `main` at pinning time) — `src/schemas/tms/{pain.001,pain.013,pacs.008,pacs.002}.json`
- [x] Implemented the validation step (`validation.service.ts`) — one `Ajv` instance, four validators compiled once at module load, `removeAdditional: 'all'` (per the AC) and `strict: false` (the vendored schemas trip ajv v8's `strictRequired` check on their own `"not": {"required":["TenantId"]}` root clause — not a defect in the schemas, `tms-service`'s own ajv must tolerate the same shape to run them at all)
- [x] The AC's "no fields stripped" requirement is actually checked, not assumed — each validator runs against a clone and diffs it against the original; a real strip logs its own warning, independent of whether validation otherwise passed
- [x] Implemented the pacs.008 field-completeness regression check (R-35) — `checkPacs008Completeness`: `PmtId.EndToEndId`/`Dbtr.Nm`/`Cdtr.Nm`/`DbtrAcct.Nm`/`CdtrAcct.Nm` all non-empty (schema validation only confirms the properties exist, not that they hold a real value — this codebase's own empty-string-degraded-default would otherwise sail through unnoticed)
- [x] Wired the failure path into `pipeline.service.ts` — a validation or completeness failure is a genuine, immediate dead-letter (`markWriteAheadFailed`, `LOCAL_VALIDATION_FAILED`), not a retry candidate: the same pinned-schema failure would repeat identically on every sweep retry. Reused the write-ahead store's existing DLQ path (`write-ahead.service.ts` already _is_ the write-ahead/DLQ store) rather than building a new one. "Raises an alert" (AC) is a dedicated Prometheus counter, `ppa_local_validation_failed_total`, labeled by message type — same shape as US-PPA-07's domestic-discard counter
- [x] Write tests (Jest) — `validation.service.test.ts`: each of the four message types against a hand-verified fully-schema-complete fixture (happy path, confirmed against the real compiled validators before being written as a test), the pacs.008 field-completeness check against both a complete and a degraded (no `ilpPacket`) output; `pipeline.service.test.ts`: the schema-failure dead-letter path for pain.001/pain.013/pacs.008, and a dedicated completeness-only-failure case (schema-valid, but `EndToEndId`/`Cdtr.Nm`/`CdtrAcct.Nm` empty)
- [x] ~~🚩 REAL, EXPECTED CONSEQUENCE: this codebase's own pain.001/pain.013/pacs.008 mapping is not schema-complete yet (already flagged under US-PPA-08/09/10's own Todos — `PmtMtd`/`ReqdAdvcTp`/`ReqdExctnDt`/`RgltryRptg`/`SplmtryData`/etc. not yet mapped), so today's real traffic dead-letters at this step for those three message types until that mapping gap closes — this is the validator correctly surfacing an existing gap, not a bug introduced here. pacs.002 and pacs.008 (when a real `ilpPacket`/cached quote leg are present) already validate cleanly~~ — largely resolved in the cross-cutting pain mapping pass: pacs.008/pacs.002/pain.013 now validate and dispatch; pain.001 remains blocked on four open FSD-owner questions
- [ ] 🚩 DEFERRED: no DLQ client beyond the existing write-ahead-store `failed` status exists (nothing separately pages/alerts beyond the new Prometheus counter) — reusing the existing store was a deliberate choice (see above), not an oversight, but a dedicated alerting integration is still out of scope for this pass

### US-PPA-13 — Send Validated Messages to Tazama TMS

- [x] Implemented version-pinned dispatch — `clients/tms.ts`'s `postToTms`: `POST {TMS_BASE_URL}/v1/evaluate/iso20022/{isoMessageType}` (`IsoMessageType`'s own enum values already are the exact version-pinned suffixes, no separate lookup table needed), `Content-Type: application/json`, one attempt per call - retry/backoff is `dispatch.service.ts`'s job, not this client's
- [x] Implemented mTLS - a real `undici.Agent` built from `TMS_MTLS_{CERT,KEY,CA}_PATH` (PEM files, same convention as the inbound server's `MTLS_*` config), lazily constructed once and reused. `fetchImpl`/`dispatcherFactory` are injectable so `postToTms` is unit-tested without a real TLS handshake (`tms.test.ts`) - real callers use the defaults
- [x] RESOLVED: implemented the real "Auth-lib → Auth-service → Keycloak" bearer-token chain (FSD §6.6) - `auth.service.ts`'s `getBearerToken` logs in against auth-service's real `POST /v1/auth/login` (username/password from `TMS_AUTH_USERNAME`/`TMS_AUTH_PASSWORD`), caches the returned Tazama JWT, and proactively refreshes 30s ahead of its own `exp` claim (decoded, not verified - verification is TMS's job). Concurrent callers around expiry share one in-flight login rather than each triggering their own. Verified against a real, locally deployed `auth-service`/`tms-service`/Keycloak stack - see `deploy/README.md` (sibling directory to this repo) for that setup and what it does/doesn't prove
- [x] Verified live: a schema-valid pacs.002 sent to the real local `tms-service` with no token returned a genuine `401 Unauthorized` (auth enforcement is real, not assumed) using our exact pinned US-PPA-12 schema fixture with zero changes needed - direct confirmation the pinned schema matches what the live service actually enforces
- [x] Implemented the retry/backoff/jitter policy - `dispatch.service.ts`'s `sendWithRetry`: up to `TMS_RETRY_MAX_ATTEMPTS` (default 3) on 5xx/timeout, exponential backoff (`TMS_RETRY_BASE_DELAY_MS`, default 1s, doubling per attempt) plus up to 50% jitter, reusing the exact same pinned message/`MsgId` on every retry (never rebuilt - the retry loop only re-sends, it never calls back into `translation.service.ts`). A 4xx never retries (AC)
- [x] Implemented the PPA→TMS circuit-breaker state machine - `circuit-breaker.service.ts`: classic closed/open/half-open, driven entirely by real send attempts rather than a background poller (`isTmsCircuitOpen` itself performs the open→half-open transition once `TMS_BREAKER_RESET_INTERVAL_MS` has elapsed, letting exactly the next attempt through as the health probe). Trips after `TMS_BREAKER_FAILURE_THRESHOLD` (default 5) consecutive 5xx/timeout failures **across messages** - every failed attempt counts, not just per-message exhaustion; a 4xx is breaker-neutral (a payload problem, not a TMS-health signal)
- [x] Wired the breaker's open state into US-PPA-02's per-request 503 gate (`router.ts`'s `acknowledge`) - back-pressures MLA the same way a ValKey/write-ahead-store outage already does, rather than acking events PPA already knows it can't deliver
- [x] Exposed the breaker state as a metric per US-MON-01 - `ppa_tms_circuit_breaker_state` (Gauge: 0=closed, 1=half-open, 2=open), same registry as US-PPA-07's/US-PPA-12's counters
- [x] Wired `claimTriggerOnce`/the new `releaseTriggerClaim` (US-PPA-04) immediately around the real send, inside `dispatchToTms` - claimed before attempting, released on a 4xx or exhausted-retries dead-letter (a corrected/retried resend must not be blocked as a false duplicate), never released on success (the permanent dedup record)
- [x] Implemented every AC-specified success side effect in `dispatchToTms`: pacs.008's post-send `{InstrId, EndToEndId}` write-back (US-PPA-10/11 dependency, via `mergeState`'s new `pacs008SentIds` field - also fixed `cache.ts`'s `hashToState`, which declared the field but never actually parsed it back out of the hash); pacs.002-is-terminal ValKey state clear (FSD §6.4.4, "not simply on pacs.008" - new `clients/cache.ts` `clearState`); write-ahead resolve on any success
- [x] Retry/breaker numeric defaults (attempts, backoff, threshold, interval) are configurable via env with placeholder defaults borrowed from the FSD's only concretely-stated numeric precedent elsewhere in the same document (the analogous MLA→PPA retry) - explicitly flagged, per your instruction, pending FSD Open Item #1/R-31's real confirmation
- [x] Write tests (Jest) covering: successful send (and its type-specific side effects), a 5xx retried then succeeding (same `postToTmsFn` call, same message, backoff invoked), a 4xx dead-letter with claim release, retry exhaustion, a duplicate claim resolving without a send attempt, the circuit breaker's full closed→open→half-open→closed/open cycle, and the breaker-open gate leaving an entry untouched rather than dead-lettering it (`tms.test.ts`, `dispatch.service.test.ts`, `circuit-breaker.service.test.ts`, `auth.service.test.ts`, plus `idempotency.service.test.ts`'s new `releaseTriggerClaim` cases and a `pipeline.service.test.ts` end-to-end case)
- [x] VERIFIED LIVE (real Keycloak realm/client/user, real credentials): login succeeds (`200`, real signed RS256 JWT), and all four `/v1/evaluate/iso20022/*` routes pass real tenant extraction + a real per-route Keycloak client-role check (`POST_V1_EVALUATE_ISO20022_{PAIN_001_001_11,PAIN_013_001_09,PACS_008_001_10,PACS_002_001_12}` - one role per route, checked after tenant extraction, confirmed from `tms-service`'s own `authHandler.ts`; not documented anywhere in the FSD or either service's own README - discovered by reading `router.ts`'s `routePrivilege` map). Past that point `tms-service` fails with a genuine Postgres `relation "pacs008" does not exist` - Tazama's own schema isn't provisioned by the local test deployment, a separate, out-of-scope gap (see `deploy/README.md`'s "Verified live" section), not a PPA defect
- [ ] 🚩 TO CONFIRM before this is genuinely production-ready: the real FSD Open Item #1/R-31 retry/breaker numbers (the Keycloak-side setup itself is now done and verified, see above)
- [ ] 🚩 KNOWN GAP, not this story's to fix: `tms-service` itself has no TLS of its own (confirmed from its source) - real mTLS enforcement happens at a gateway/mesh layer in actual deployments. PPA's own mTLS client code is real and complete regardless; only the local test deployment runs plain HTTP to TMS. See `deploy/docker-compose.yaml`'s top-of-file note
- [x] VERIFIED LIVE, at the code level (not just curl): ran PPA's actual built `getBearerToken()`/`postToTms()` - zero injected fakes - against the live local stack. Got a real token, sent a real pacs.002, got back the exact same classified `server-error` (500, `relation "pacs008" does not exist`) as the curl tests - confirms the production code path behaves identically to what curl already proved, not just the wire protocol in isolation

### US-PPA-15 — Dead-Letter Queue: Write, Alert, and Support Replay

Epic 10. The DLQ already exists in substance - `write_ahead` _is_ the DLQ (FSD §4.7, "one store, two write paths"), and `markWriteAheadFailed` already dead-letters with a reason on every failure path built so far. What's actually new here: a generic write-time alert (today only two specific paths have their own counter), `isoMessageType` on the row, operator-triggered replay with its own audit trail, and 90-day retention.

Two design decisions confirmed before starting:

- Replay is a **new, separate HTTP listener** with its own mTLS operator CA - not a route on the MLA-only ingress listener (which is allow-listed to exactly MLA's certificate, US-PPA-01) and not bearer-token auth. Mirrors the precedent already in this codebase (`metrics-server.ts` runs its own listener because Prometheus is a different caller than MLA) - keeps MLA's allow-list untouched and gives operators a real, auditable per-cert identity rather than a shared secret.
- Replay re-injects through the **same `processEnvelope`** the startup sweep and live ingress already share - no separate reprocessing path to keep in sync.

- [x] Added `iso_message_type` (nullable) to `write_ahead`'s schema, recorded by `markWriteAheadFailed` whenever the caller knows it - every real dead-letter call site now passes it (`pipeline.service.ts`'s `ANCHOR_UNRESOLVED`/`LOCAL_VALIDATION_FAILED`, `dispatch.service.ts`'s `TMS_CLIENT_ERROR`/`TMS_DELIVERY_FAILED`, the sweep's `SWEEP_EXHAUSTED` - all derived via `classifyTrigger`, which only needs `{eventType, msgType}`, both always present even when the anchor itself never resolved)
- [x] Added `ppa_dlq_write_total` (labeled by error `code`), incremented from inside `markWriteAheadFailed` itself and from `writeAheadValidationFailure`'s own insert path - the two choke points every dead-letter write already funnels through, so this is two call sites total, not N
- [x] New separate mTLS listener (`clients/operator.ts`, mirrors `metrics-server.ts`'s pattern) exposing `POST /dlq/:id/:msgType/replay`, gated by a dedicated `OPERATOR_MTLS_*` operator CA - own port (`OPERATOR_PORT`, default 3010), own dev cert set generated the same way as the ingress one (`certs/ppa-operator-server.*`, `certs/operator-client.*`, `certs/operator-client-ca.crt`); `npm run curl:operator:replay` to smoke-test it manually
- [x] `replayWriteAhead` (`write-ahead.service.ts`): looks up the entry, refuses (`notFailed`/`notFound`) unless it's a genuine `failed` DLQ entry, re-injects through the same `processEnvelope` the sweep and live ingress already share, writes its own `replay-of` audit entry either way
- [x] `replay-of` audit trail - went with the small dedicated `audit_log` table as planned (`schemas/audit-log.ts`, `audit-log.service.ts`) - `target_id` is the `write_ahead.id` being replayed, `outcome` is `resumed`/`failed`, `detail` carries the failure message when there is one. Deliberately not the full FSD §10.4 shape (isoMessageType, retry count, degraded flag, DLQ reference) - that's a separate, cross-cutting concern this table doesn't attempt
- [x] 90-day retention/purge - went with the in-process interval timer as planned (`startDlqPurgeScheduler`/`stopDlqPurgeScheduler`, wired into `index.ts`'s boot/shutdown), configurable via `DLQ_RETENTION_DAYS`/`DLQ_PURGE_INTERVAL_MS`. `purgeExpiredDlqEntries` itself only ever removes `failed` rows past the retention window - `pending`/`completed` entries are never purged regardless of age
- [x] Write tests (Jest) covering: `isoMessageType` recorded on every real dead-letter path, the DLQ-write counter incrementing, `getWriteAheadEntry`, every `replayWriteAhead` outcome (`resumed`/`failed`/`notFound`/`notFailed`) including the audit-log rows each one writes, `purgeExpiredDlqEntries`'s retention boundary (older purged, newer and non-`failed` untouched regardless of age), and the operator route end-to-end via `inject()` (`write-ahead.service.test.ts`, `audit-log.service.test.ts`, `operator.test.ts`, `metrics.service.test.ts`)
- [ ] 🚩 OUT OF SCOPE for this pass, per the story's own Assumptions: the actual alerting destination (Slack/PagerDuty/email - R-37, tracked as infrastructure setup, not this story) and distinguishing US-PPA-16's "parked" entries from genuine failures in operator tooling (that distinction is US-PPA-16's own story)

#### Addendum — A Real Bug Found Building Replay: `sweepOne`/`replayWriteAhead` Were Inferring Success from "Didn't Throw"

Both the startup sweep (`sweepOne`, US-PPA-02 addendum) and this story's new `replayWriteAhead` originally called `reprocess(envelope)` and treated "no exception" as "succeeded" - resolving the entry unconditionally in that branch. That was correct back when anything surviving past classification ended in a genuine `throw new Error('Epic 7 translation pipeline is not implemented yet')`. It quietly stopped being correct once US-PPA-08 through US-PPA-13 landed: every real dead-letter path in `processEnvelope` (`ANCHOR_UNRESOLVED`, `LOCAL_VALIDATION_FAILED`, `TMS_CLIENT_ERROR`/`TMS_DELIVERY_FAILED`) now dead-letters the entry _itself_ and returns normally - it doesn't throw. Nothing caught this because the sweep's own tests only ever used trivial reprocess doubles (`async () => {}` for success, a bare `throw` for failure), never the real `processEnvelope`.

Caught it building this story: replaying a genuinely unresolvable entry came back `resumed`, because `replayWriteAhead` saw `processEnvelope` return without throwing and blindly called `resolveWriteAhead` - overwriting the `failed` status `processEnvelope` had just written with `completed`.

**Fix (in both places, confirmed before implementing given it touches already-shipped, tested US-PPA-02 behaviour):** read the outcome from the entry's own resulting `write_ahead` status after calling `reprocess`, not from whether it threw. `processEnvelope` is already the single source of truth for what actually happened to an entry; a caller re-inferring that from throw/no-throw was always going to drift out of sync with it as more real terminal paths were added. A clean return that leaves the entry `failed` (self-dead-lettered, e.g. `ANCHOR_UNRESOLVED`) is now trusted as-is and doesn't touch the sweep's attempt budget; a clean return that leaves it `pending` (e.g. the PPA→TMS circuit breaker was open) counts toward the budget exactly like a thrown exception always did.

- [x] Fixed `sweepOne` and `replayWriteAhead` to both read the entry's resulting status rather than inferring from throw/no-throw
- [x] Updated the sweep's existing "resumes and resolves" test - its trivial reprocess double now resolves the entry itself, matching what real `processEnvelope` does on every real success path
- [x] Added tests for the two new distinctions this fix makes possible: a clean-return-but-already-self-dead-lettered outcome (trusted as-is, doesn't touch attempts) and a clean-return-but-still-pending outcome (counts toward the retry budget, same as a thrown exception)
- [x] VERIFIED LIVE, at the code level (not just curl): ran PPA's actual built `getBearerToken()`/`postToTms()` - zero injected fakes - against the live local stack. Got a real token, sent a real pacs.002, got back the exact same classified `server-error` (500, `relation "pacs008" does not exist`) as the curl tests - confirms the production code path behaves identically to what curl already proved, not just the wire protocol in isolation

#### Addendum — Operator-Replay mTLS Removed (Follow-on to the Ingress Revision Above)

Same reasoning as the ingress listener's own mTLS removal (see US-PPA-01's addendum above), applied here too, confirmed with you: this listener was never on MLA's path at all, only reachable by operator tooling in the same environment, so its own cert check added no real boundary beyond what network segmentation already had to provide anyway. One difference worth being explicit about - unlike the ingress case, this listener performs a privileged, state-changing action (replaying a DLQ entry), so restricting its port to trusted operator tooling only matters at least as much as it did before, it's just enforced at the network layer now instead of doubled up at the application layer too. Checked the `replay-of` audit trail (`audit-log.service.ts`) before assuming this was safe: it never actually recorded the caller's cert subject in the first place (`target_id`/`outcome`/`detail` only), so nothing regresses there.

- [x] Removed the operator listener's `https`/mTLS options from `initializeOperatorServer` (`clients/operator.ts`) - now builds and serves a plain-HTTP app, same as `operator.test.ts` already exercised via `inject()`
- [x] Removed `OperatorConfig.mtls` and the now-fully-unused `MtlsConfig` type entirely (`interfaces/config.ts`), and the `OPERATOR_MTLS_CERT_PATH`/`_KEY_PATH`/`_CA_PATH` env vars (`config.ts`, `.env`, `.env.template`, `docker-compose.yml`)
- [x] `npm run curl:operator:replay` no longer presents a client cert
- [x] Full verification loop (`tsc`, `eslint`, `prettier`, Jest) re-run clean after both this and the ingress mTLS removal
- [ ] 🚩 Same operational caveat as the ingress addendum: this listener's port must actually be firewalled to trusted operator tooling only in every real environment - confirm with whoever owns that deployment config

### US-PPA-16 — Park Correlation State Before ValKey TTL Expiry

A real gap confirmed before starting: today, a pacs.002 trigger with no cached `pacs008SentIds` (either the pacs.008 leg never sent, or its ValKey entry simply expired) still gets built and sent to TMS with blank `OrgnlInstrId`/`OrgnlEndToEndId` (`resolveOriginalIds` logs a warning and returns `''`/`''` rather than refusing) - directly against this story's own AC ("not forwarded to TMS without identity resolution") and R-04's "never synthesize a pacs.002" prohibition. Confirmed with you before touching it: `handlePacs002` now refuses to send when no identity is resolvable anywhere (live cache or parked store), dead-lettering instead - tightening already-shipped US-PPA-11/13 behaviour, not just adding new code. This also dead-letters the genuine early-race case (fulfil arrives before the prepare's pacs.008 has even been sent yet) the same way, since nothing in this story alone can tell that apart from "never coming" - that distinction is exactly what US-PPA-17's bounded hold-and-retry is for.

- [x] Implemented TTL-expiry monitoring - `clients/cache.ts`'s `scanAtRiskCorrelations`: a `SCAN`-based sweep (`MATCH correlation:*`, cursored, never `KEYS`) finding legs within a configurable TTL threshold (`CACHE_PARK_THRESHOLD_SECONDS`, default 30s) that are "in-progress" per the AC - `pacs008SentIds` is set (a completed leg's key is already gone; `dispatchToTms` deletes it on pacs.002 success, so a live key with that field set IS exactly "pacs.008 sent, pacs.002 not yet")
- [x] Implemented the park-before-expiry write - `parked_correlation` (`schemas/parked-correlation.ts`), a new dedicated table keyed by anchor/`transferId` (direct lookup, per the story's own Assumption), holding the full `TransactionState` snapshot as JSONB - not a second use of `write_ahead`, which is shaped for one `EventEnvelope` per row, not a correlation-leg snapshot (same reasoning as US-PPA-15's `audit_log` getting its own table). `parked-correlation.service.ts`'s `parkCorrelationState` is an idempotent upsert; `correlation-park.service.ts`'s `parkAtRiskCorrelations` (an in-process interval scheduler, `CACHE_PARK_SCAN_INTERVAL_MS` default 10s, same operational-choice reasoning as US-PPA-15's DLQ purge timer) checks `getParkedCorrelation` first so an already-parked leg isn't re-written or re-alerted on every scan cycle
- [x] Raised the AC's distinct informational alert on park - `ppa_correlation_parked_total` (new Prometheus counter, `metrics.service.ts`), separate from `ppa_dlq_write_total` (US-PPA-15) - parking is explicitly not a failure (AC: "does not raise the same alert as a true dead-letter")
- [x] Implemented the late-arrival lookup - `pipeline.service.ts`'s `resolveTransferState`: `handlePacs002` checks `parked_correlation` by anchor whenever the live (possibly freshly-recreated-by-`HSETNX`) cache state has no `pacs008SentIds`, before giving up
- [x] Implemented the "never synthesize" refusal (R-04) - if identity resolves nowhere (live cache or parked store), `handlePacs002` dead-letters (`markWriteAheadFailed`, new `IDENTITY_UNRESOLVED` code) and never calls `buildPacs002`/`dispatchToTms` at all - this also covers the "error callback, no cached transaction" case (R-33) for free, since `classifyTrigger` collapses both the fulfil and error-callback onto the same TRANSFER+callback trigger already
- [x] Cleaned up a resolved leg's parked entry alongside the existing ValKey `clearState` call on a successful pacs.002 send (`dispatch.service.ts`'s new `deleteParkedCorrelation` call) - a no-op if nothing was ever parked, so a completed leg doesn't linger in `parked_correlation` until the 90-day purge
- [x] Write tests (Jest) covering: `scanAtRiskCorrelations`'s TTL-threshold and in-progress filtering (`cache.service.test.ts`), `parked-correlation.service.ts`'s park/get/delete/idempotency/alert-counter behaviour and `correlation-park.service.ts`'s scan-and-park/no-double-park/nothing-at-risk cases (their own dedicated test files), and `pipeline.service.test.ts`'s late-arrival-resolved-from-parked-store, identity-unresolved-anywhere (R-04), and error-callback-no-cached-transaction (R-33) cases
- [x] Updated `pipeline.service.test.ts`'s existing cross-border TRANSFER-callback test to seed a real `pacs008SentIds` mapping (via `mergeState`) rather than relying on the old blank-identifiers fallback the test used to exercise - that fallback path is exactly what this story's R-04 refusal removes from the live pipeline
- [ ] 🚩 OUT OF SCOPE per the story's own Assumptions: the FSD's Open Item #9 residual case (PPA itself down long enough that it never got to park anything) needs separate handling confirmed with Paysys, not attempted here

### US-PPA-17 — Handle Out-of-Order Arrival (Fulfil Before Prepare)

A real gap found while designing this, confirmed with you before implementing: every event type's request and callback share the exact same envelope `id` (confirmed empirically in `ingress-examples.ts` - e.g. TRANSFER's prepare and fulfil both carry the transferId as `id`), and `write_ahead` was keyed by `id` alone, upserting on conflict (`ON CONFLICT (id) DO UPDATE SET envelope = ...`). So a fulfil dead-lettered as "no prepare yet" under that shared id would have its envelope silently overwritten the moment the late prepare durably records itself under that same id - the AC's "retrieve the parked fulfil from the DLQ" can't work against the shared row as written. Originally worked around with a synthetic held-fulfil id; **superseded by the root-cause fix below** (found during your own review of this story) before this was committed - see that addendum for the final shape.

- [x] Implemented the bounded hold-and-retry - `pipeline.service.ts`'s `resolveTransferStateWithHold`: on a pacs.002 trigger with no identity resolvable yet (US-PPA-16's `resolveTransferState`), re-checks the live cache fresh after each backoff instead of dead-lettering on the first miss. Reuses `configuration.tms.retry`'s numbers verbatim - "the existing retry budget (§6.7), not a separate mechanism" (AC) - rather than a second set of attempt/backoff constants; the exponential-backoff-with-jitter formula itself was extracted from `dispatch.service.ts` into a shared `backoff.ts` so both stories' retries stay in sync by construction, not by copy
- [x] Implemented the hold-exhausted dead-letter - `markWriteAheadFailed` on the fulfil's own `{id, msgType: 'callback'}` row (`IDENTITY_UNRESOLVED`) - now genuinely its own row, immune to the prepare's writes, see the addendum below
- [x] Implemented the late-prepare reconciliation - `pipeline.service.ts`'s `handlePacs008` now calls `reconcileHeldFulfil` after its own dispatch attempt: if the callback's own row is `failed` for this transferId and the prepare's own pacs.008 send genuinely succeeded (checked via the live cache's `pacs008SentIds`, not inferred from `dispatchToTms` returning without throwing - the same "don't trust throw/no-throw" fix as US-PPA-15's sweep/replay bug), the fulfil is replayed through `processEnvelope` again automatically - no operator action or restart needed
- [x] `processEnvelope` gained an optional `ProcessEnvelopeDeps` (`sleepFn`) parameter, threaded through every translation handler, purely so tests never wait through a real bounded hold - existing callers (`router.ts`, the startup sweep, operator replay) are unaffected, since the parameter defaults
- [x] Write tests (Jest) covering: the bounded hold resolving mid-window once a concurrent prepare merges `pacs008SentIds` into the live cache, hold-exhausted dead-letter, and a full real-fixture (FSD §7 corridor capture) simulated race - fulfil processed first (dead-lettered under its own row), prepare processed second (validates, dispatches, and automatically reconciles the fulfil, which itself then dispatches) - confirming both legs end up independently `completed`
- [ ] 🚩 NOT ATTEMPTED per the story's own note: re-deriving §6.4.8/§9.4/§9.6's out-of-order rationale to the audit-topic architecture and confirming its partition key (R-29) - an FSD/story-doc fix, not a code change this pass makes

#### Addendum — A Real Data-Integrity Bug Found in Review: `write_ahead` Keyed by `id` Alone Let Request and Callback Silently Overwrite Each Other

While reviewing this story with you, `heldFulfilId`'s own doc comment turned out to be describing a bug bigger than the one story it was built to work around: **every** event type's request and callback share the same envelope `id` (confirmed against real fixtures - QUOTE, FXQUOTE, TRANSFER, FXTRANSFER all do this), and `write_ahead` keyed on `id` alone meant whichever leg's `writeAhead()` call landed second silently overwrote the first leg's `envelope` column - while `status`/`error` stayed whatever the first leg had already written. Traced through concretely: if a prepare's own processing is still in flight when its callback's `writeAhead()` lands (a real race, seconds apart, not a contrived one - the same class of race this story already treats as expected traffic), and the prepare then fails, the row ends up holding the _callback's_ envelope with the _prepare's_ error - a genuinely corrupted record. Two concrete consequences, not just a documentation nit: an operator replay of that "failed" entry silently reprocesses the wrong envelope, and a crash before either leg finishes loses the first leg's content entirely (the startup sweep resumes whatever envelope was written last).

**Fix:** `write_ahead`'s primary key is now the composite `(id, msg_type)`, not `id` alone - every acked event gets its own row, matching the precedent US-PPA-04's own `{id}:{isoMessageType}` idempotency key already set for the identical reason. This is a breaking schema change for any pre-existing local/dev database (drop and let it recreate - this codebase has never shipped against a real one).

- [x] Changed `write_ahead`'s `PRIMARY KEY` to `(id, msg_type)` (`schemas/write-ahead.ts`)
- [x] Threaded `msgType` through every write-ahead function that addresses a row: `writeAhead` (conflict target), `resolveWriteAhead`, `markWriteAheadFailed`, `getWriteAheadEntry`, `sweepOne`/`incrementAttempts`, `replayWriteAhead` - and every call site across `pipeline.service.ts`, `dispatch.service.ts`, `discrimination.service.ts` (`discriminateTransfer` gained the same parameter)
- [x] **Deleted the entire held-fulfil workaround** (`heldFulfilId`/`parkHeldFulfil`/`getHeldFulfil`/`deleteHeldFulfil`) - no longer needed, since a dead-lettered fulfil now already lives at its own `{id, 'callback'}` row that nothing else can touch. `reconcileHeldFulfil` now looks that row up directly (`getWriteAheadEntry(anchor, 'callback')`) instead of a synthetic id
- [x] This also closed a second, smaller gap found in the same review pass: the old `reconcileHeldFulfil` deleted the held row _before_ reprocessing it, leaving a crash window where the fulfil's content existed nowhere durably. With no separate held row to delete, that window doesn't exist any more either - `processEnvelope` settles the fulfil's own row directly
- [x] Operator-replay API is now `POST /dlq/:id/:msgType/replay` (was `POST /dlq/:id/replay`) - `id` alone no longer identifies a unique row. Confirmed with you before implementing, since this changes an external-facing contract
- [x] Updated every affected test (`write-ahead.service.test.ts`, `operator.test.ts`, `dispatch.service.test.ts`, `discrimination.service.test.ts`, `pipeline.service.test.ts`) and added new coverage specifically for the fix: the callback leg gets its own row independent of the request leg's writes, `getWriteAheadEntry`/replay distinguish the two rows for the same id, and an operator replaying one leg never touches the other's row

### Cross-cutting — Complete the pain.001 / pain.013 Field Mapping (closes the US-PPA-08/09/12 "not schema-complete" gap)

Before this pass, real QUOTE traffic dead-lettered at local validation for both messages (pain.001 emitted ~12 of ~60 schema-required leaves, pain.013 ~5 of ~55) - flagged under US-PPA-08/09/12 as "deliberate/expected" and not escalated, which understated it: two of the four Tazama messages could not be sent at all, and the live checks only ever sent a pacs.002 (which validates), so nothing exposed it. Every missing field has a documented source or default in the FSD's field-mapping reference; this pass closed everything that didn't need a stakeholder decision.

- [x] Fixed the `InstdAmt`/`EqvtAmt` direction on pain.001 to match the validated worked sample (`InstdAmt` = FX source amount, `EqvtAmt.Amt` = target, `CcyOfTrf` = target currency, `XchgRateInf.UnitCcy` = source currency, rate = `InstdAmt ÷ EqvtAmt`) - the mapper had these inverted; also makes pain.001 consistent with pacs.008's own `InstdAmt`. Supersedes R-13 for the FX case
- [x] Completed pain.001 and pain.013 (payer/payee blocks, accounts, agents, dates, `PmtTpInf`, `Purp`, `RgltryRptg`, `RmtInf`, supplementary data, root `InitgPty`) from the quote request + the FSD's documented constants. `buildPain013` gained `state` (the cached quote request holds the payer/payee/`quoteId`/`transactionId`); `PyeeFinSvcsPrvdrComssn` defaults to 0 (schema-required)
- [x] Split the quote-stage builders into `quote-translation.service.ts` and the shared readers/party builders into `translation-helpers.ts` - `translation.service.ts` had hit the project's file-length cap; `translation.service.ts` re-exports `buildPain001`/`buildPain013` so existing imports are unchanged. Also collapsed a duplicated FX-pair read (`readFxPair`) shared by pacs.008 and the quote messages
- [x] Added the pain.001/pain.013 counterpart of R-35 (`checkPain001Completeness`/`checkPain013Completeness`): empty-string identity fields satisfy Tazama's `type: string`, so a pain.013 with no cached quote request (R-32) would otherwise pass schema validation and be sent with blank payer/payee identity - now dead-lettered (`LOCAL_VALIDATION_FAILED`, "field-completeness check failed - empty: ..."). `handlePacs008` shares the same helper, behaviour unchanged
- [x] Tests: the "currently built output is rejected" cases became real assertions - pain.013 validates end to end with nothing stripped; pain.001's only remaining rejection is exactly the decision-blocked fields, and supplying `ChrgBr` alone makes it validate (proving nothing else is missing); a pipeline test drives a real FSD §7 QUOTE callback all the way to `completed` (first pain message to reach TMS)
- [x] **RESOLVED** - all four items below were put to the FSD owner and answered; all four are now implemented and covered by tests:
  1. **`EqvtAmt` for a quote with no FX leg** (schema-required vs FSD §6.4.6's "expected absent", also blocked pain.013) - FSD owner chose discard-before-mapping over defaulting the rate to 1 ("would not be accurate"). A QUOTE trigger with no cached FX-quote state is now discriminated as domestic and discarded before mapping is ever attempted - `discriminateQuote` (`discrimination.service.ts`), mirroring `discriminateTransfer`'s existing shape (same no-retry-on-cache-miss caveat), wired into `pipeline.service.ts`'s `processEnvelope` right alongside the existing TRANSFER discrimination, counted separately (`ppa_domestic_quote_discarded_total`). Note `discriminateQuote` takes the anchor and the envelope id as two separate parameters (unlike `discriminateTransfer`'s one) - for QUOTE these are genuinely different values (`transactionId` vs `quoteId`), unlike TRANSFER where they're the same by definition; an initial implementation missed this and resolved the wrong write-ahead row, caught in review and fixed, with a regression test locking it in
  2. **`ChrgBr` default** on pain.001 and on pain.013 when the callback lacks the extension key - FSD owner confirmed `SLEV` as the pain.001 default, and for pain.013's fallback chose `SLEV` _and_ flagged degraded ("would give additional context") over a silent fallback. pain.001 always sends `SLEV` (the payee's stated value only ever arrives later, on the callback); pain.013 uses the callback's extension value when present, defaulting to `SLEV` with a logged degraded warning when it's missing
  3. **`Dbtr.MddlNm`** when the payer has no middle name - FSD owner: "Blank is fine." Defaults to the `BLANK` sentinel, matching the pattern already used elsewhere for an absent name part
  4. **`Cdtr.MrchntClssfctnCd`** when the quote's payee has no `merchantClassificationCode` - extended from item 3 by the same "Blank is fine" reasoning (flagged to the FSD owner as an assumption, not separately asked); also defaults to `BLANK`

  Small choices made without asking, still easy to revisit: `ReqdExctnDt.DtTm` on pain.013 falls back to PPA's own pinned `CreDtTm` if the callback lacks `GrpHdr.CreDtTm`; `DbtrFinSvcsPrvdrFees.Ccy` uses the request amount's currency; a payer with no date of birth gets pacs.008's `1900-01-01` sentinel

#### Addendum — Real DRPP Captures Still Dead-Lettered, Despite the Above (Found via `samples/mla-to-ppa-event-envelopes.md`)

The pass above was verified only against the FSD §7 worked example and the synthetic `ingress-examples.ts` fixtures - both of which happen to carry every optional field this mapping reads. `samples/mla-to-ppa-event-envelopes.md` (five real DRPP Kafka captures, 11-13 Aug 2026, all 40 envelopes fed through the real local MLA) showed all five still dead-lettering, every message type, zero reaching TMS - a materially different, more realistic input shape the earlier pass never saw. Confirmed root cause against each field's own row in `markdowns/03_pacs008_mapping.md`/`01_pain001_mapping.md` (the mapping doc was already correct; the code just didn't implement four of its documented rules) plus one further gap that document doesn't cover at all:

- [x] **`Purp.Cd` for `TRANSFER`/`BUSINESS`** - `03_pacs008_mapping.md`'s own table already documents `TRANSFER`/`BUSINESS` → `MP2B` alongside the implemented `TRANSFER`/`CONSUMER` → `MP2P`; only the `CONSUMER` row had ever been added to `CONFIRMED_PURPOSE_CODES`. All five real captures carry `initiatorType: BUSINESS`, so all five fell into the "no confirmed mapping" branch and dead-lettered on missing `Purp` - a documented mapping the code simply never implemented, not a new decision
- [x] **`SttlmInf.SttlmMtd` / `ChrgBr` on pacs.008** - same doc documents fallbacks (`"CLRG"` / `"SLEV"`) for when the quote callback carries no `extensionList` at all; the code read the extension but omitted the whole field on a miss instead of applying the documented fallback. None of the five real captures carry an `extensionList`
- [x] **`RmtInf.Ustrd` on pacs.008** - same doc's documented rule: `""` if the quote request carries no `note`; the code omitted the whole `RmtInf` object instead. **Extended by direct analogy to pain.001's own `RmtInf.Ustrd`**, which reads the identical source field (`body.note`, same message) but has no fallback stated in its own doc (`01_pain001_mapping.md`) - applying the same `""` default there too rather than leaving it as a second, inconsistent gap
- [x] **`Dbtr.Nm`/`InitgPty` on pacs.008 (D10)** - the mapping doc's own D10 rule: join `firstName middleName lastName` from `personalInfo.complexName`, falling back to `payer.name` when that doesn't resolve. The code read `payer.name` but wired that fallback to `DbtrAcct.Nm` instead of `Dbtr.Nm`/`InitgPty` - a real, not-hypothetical gap: every one of the five real captures sends `complexName` as a single opaque PII-tokenized string (MLA's own US-PII-01/02 tokenization), not the `{firstName, middleName, lastName}` object the golden-path fixture uses, so `Dbtr.Nm` came out empty and the message dead-lettered on the field-completeness check even though `payer.name` was present the whole time. **Extended by the same direct analogy to pain.001's own `Dbtr.Nm`/`InitgPty`**, built from the identical source field via the same shared `buildQuoteBlocks` helper
- [x] Added regression tests locking in all four fixes on both pacs.008 and pain.001 (the two `RmtInf`/`Dbtr.Nm` extensions are pain.001-specific tests, since pain.013 has no `RmtInf` at all per its own doc and shares `buildQuoteBlocks`' `Dbtr.Nm` fix automatically); full verification loop (`tsc`, `eslint`, `prettier`, Jest) re-run clean, 256/256
- [x] **Re-verified end to end against a re-exported copy of the same doc that includes the full `ilpPacket` bytes** (previously omitted for length): parsed all 40 real envelopes (5 transactions × 8) straight out of the markdown's own fenced JSON blocks and replayed each transaction through the real pipeline, in real corridor order. All 40 now reach `completed` and dispatch to TMS - zero dead-letters, up from zero-of-forty before this pass. That replay surfaced two further real gaps the field-by-field review alone hadn't caught, both fixed and covered by regression tests:
  - **`TxSts`/`AccptncDtTm` on pacs.002** - the real TRANSFER callback body is the same ISO-egress shape (`{GrpHdr, TxInfAndSts}`) `classification.service.ts`'s `extractDirectAnchor` had already flagged as FXTRANSFER's callback shape ("a single Kafka record can carry both...representations"); TRANSFER turns out to carry it too, not the FSPIOP-native `transferState`/`completedTimestamp` the golden-path fixture uses. `readTransferState`/`readCompletedTimestamp` now check both shapes; `TRANSFER_STATE_TO_TX_STS` gained the two ISO-egress codes actually observed (`COMM`→`ACSC`, `RESV`→`ACSP`, by direct analogy to the FSPIOP codes already mapped) - no `ABORTED`-equivalent guessed, since none appears in this golden-path-only capture set (same caveat `04_pacs002_mapping.md`'s own Row 7 already flags for the error path)
  - **`Dbtr.Nm`/`InitgPty` when the payer has neither `complexName` nor `name` at all** - Transaction 5's own note flags this as "a real, naturally-occurring variant, not an injected fault." New `resolveDebtorName` degrades to the payer's MSISDN as the final fallback, mirroring the payee's own already-confirmed MSISDN degrade (`resolveCreditorName`, FSD Open Item #4) - same reasoning, mirrored side, on both pacs.008 and pain.001 (shared `buildQuoteBlocks`)
  - Full verification loop (`tsc`, `eslint`, `prettier`, Jest) re-run clean, 259/259

## Scripts

| Command                           | Purpose                                                                                                       |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `npm run build`                   | Compile TypeScript → `build/`                                                                                 |
| `npm start`                       | Run the compiled build (`node -r dotenv/config build/index.js`)                                               |
| `npm test` / `npm run test:watch` | Run the Jest suite (coverage enforced) / watch mode                                                           |
| `npm run lint` / `npm run fix`    | Check / auto-fix lint & format issues                                                                         |
| `npm run curl:health`             | Smoke-test the ingress's `/health/live` (needs a running server, see [Local Development](#local-development)) |
| `npm run curl:operator:replay`    | Manually smoke-test the operator-replay endpoint                                                              |
| `npm run clean`                   | Remove `build/`, `node_modules/`, `coverage/`, lockfile                                                       |
| `npm run postman:generate`        | Rebuild, then regenerate `postman/cch-ppa.postman_collection.json` from `src/schemas/ingress-examples.ts`     |
