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

## Behaviour Notes

- **Auth:** `auth.service.ts` logs in against `auth-service` (`POST /v1/auth/login`), caches the Tazama JWT and refreshes it ahead of its `exp` claim (FSD §6.6). Verified against the stack in `../deploy/` (see `deploy/README.md`).
- **Message coverage:** all four Tazama messages (`pain.001`, `pain.013`, `pacs.008`, `pacs.002`) are built, validated and dispatched to TMS.
- **Domestic quotes:** a QUOTE with no cached FX-quote state is treated as domestic and discarded before mapping (`discriminateQuote`, counted by `ppa_domestic_quote_discarded_total`). It is not dead-lettered.
- **Field defaults:**
  - `ChrgBr` defaults to `SLEV`. On pain.013 a missing callback value is also logged as degraded.
  - `Dbtr.MddlNm` and `Cdtr.MrchntClssfctnCd` default to `BLANK`.
  - `Dbtr.Nm` falls back from `complexName` to `payer.name`, then to the payer's MSISDN.
  - pacs.008 `SttlmInf.SttlmMtd`/`ChrgBr` and `RmtInf.Ustrd` fall back to `CLRG`/`SLEV`/`""` when the quote callback carries no extension list or note.
- **Purpose codes:** `TRANSFER`/`CONSUMER` maps to `MP2P` and `TRANSFER`/`BUSINESS` to `MP2B`.
- **pacs.002:** `TxSts`/`AccptncDtTm` are read from either the FSPIOP-native or the ISO-egress callback shape.
- **Missing identity:** a pacs.002 whose identity resolves nowhere (live cache or parked store) is held and retried within the TMS retry budget, then dead-lettered. It is never sent with blank `OrgnlInstrId`/`OrgnlEndToEndId`.
- **Held fulfils:** a fulfil that arrives before its prepare is replayed automatically once the prepare's pacs.008 send succeeds.
- **Write-ahead keying:** `write_ahead` is keyed on `(id, msgType)`, since a request and its callback share the same envelope `id`.
- **Operator replay:** `POST /dlq/:id/:msgType/replay`.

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
│   ├── tms.ts                # one PPA->TMS POST attempt (mTLS via undici Agent), real network - istanbul-ignored, injectable for tests
│   ├── metrics-server.ts    # Prometheus scrape endpoint - separate listener, no mTLS
│   └── operator.ts          # operator-replay listener - separate plain-HTTP listener, POST /dlq/:id/:msgType/replay
├── services/
│   ├── health.service.ts          # Liveness/readiness logic
│   ├── write-ahead.service.ts     # Persist, resolve, dead-letter, startup sweep, replay + DLQ purge scheduler
│   ├── audit-log.service.ts       # replay-of audit trail
│   ├── parked-correlation.service.ts # park/get/delete a leg's TransactionState snapshot (parked_correlation table)
│   ├── correlation-park.service.ts   # ValKey TTL-expiry scan + park scheduler, on top of parked-correlation.service.ts
│   ├── classification.service.ts  # Trigger + cacheable-content classification, anchor extraction
│   ├── correlation.service.ts     # Anchor resolution (incl. quote-id-map lookup) + cache-merge orchestration
│   ├── idempotency.service.ts     # atomic check-and-set, claimed/released around the real send
│   ├── discrimination.service.ts  # domestic vs. cross-border, silent discard
│   ├── metrics.service.ts         # Prometheus counters/gauges (prom-client) - domestic-discard, local-validation-failed, circuit-breaker state
│   ├── ilp.service.ts             # real ILP v4 packet decode (ilp-packet)
│   ├── translation.service.ts     # pacs.008/pacs.002 field mapping + all four messages' MsgId/CreDtTm pins (re-exports the quote-stage builders)
│   ├── quote-translation.service.ts # pain.001/pain.013 field mapping - the shared payer/payee/amount blocks + both builders
│   ├── translation-helpers.ts     # Message-agnostic readers + party/account builders shared by both translation modules
│   ├── validation.service.ts      # local validation against pinned Tazama ajv schemas + pacs.008 field-completeness check
│   ├── auth.service.ts            # real bearer-token fetch against auth-service (POST /v1/auth/login), cached + proactively refreshed
│   ├── circuit-breaker.service.ts # PPA->TMS circuit breaker state machine (closed/open/half-open)
│   ├── backoff.ts                 # Shared exponential-backoff-with-jitter formula (dispatch retry + hold-and-retry)
│   ├── dispatch.service.ts        # claim + retry/backoff/jitter + breaker + success/failure side effects
│   └── pipeline.service.ts        # Composes classify/correlate/translate/validate/send into one post-ack stage
├── interfaces/               # Shared TypeScript types, one file per domain
└── schemas/
    ├── tms/                   # Pinned Tazama ajv schemas, vendored verbatim from tms-service
    ├── ingress-examples.ts    # Real FSD §7 corridor-capture envelopes - feeds both Swagger examples and the Postman collection
    ├── operator-routes.ts     # the operator-replay route's Fastify schema (params validation + response shapes) - not Swagger-exposed, see "API Documentation & Testing Tools"
    └── ...                    # JSON Schema (envelope) + OpenAPI route schemas + DDL

postman/                       # Postman collection + its generator script (see "API Documentation & Testing Tools" below)
```

**Ingress:** four per-action POST endpoints
(`/QUOTES`, `/FXQUOTES`, `/TRANSFERS`, `/FXTRANSFERS`) plus `/health/live`
and `/health/ready`. Originally this listener ran its own mutual TLS
(`requestCert` + `rejectUnauthorized`), but that
turned out to be unnecessary once Nginx sat in front of PPA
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
inbound mTLS too, for the same reason.

**Write-ahead persist:** before acknowledging MLA, PPA checks
that both its write-ahead store (PostgreSQL) and ValKey are reachable — a
503 on either, with no persist and no ack. If both are reachable, the
envelope is written atomically before returning 200; a write failure after a
successful reachability check also returns 503. See `src/schemas/write-ahead.ts`
for the table DDL.

**Envelope validation:** the ingress ajv schema enforces the structural checks; on rejection, the envelope is written to the
DLQ as `failed` (with a synthetic id if `id` itself is missing) alongside
the specific failed check, then a 400 is returned as before.

**Idempotency before translation:** `claimTriggerOnce(id, isoMessageType)`
does an atomic check-and-set against a dedicated `processed_pairs` table before any
trigger event (Quote/Transfer request or callback) would be translated — a repeat is
silently dropped. FXQUOTE/FXTRANSFER are never triggers, so idempotency doesn't apply
to them at all.

**Classification and correlation:** every event resolves to a shared
transaction anchor (`correlation.service.ts`'s `resolveAnchor`) and merges its
cacheable data into one accumulated ValKey hash per leg (`cache.ts`'s `mergeState`,
an atomic Lua script), regardless of whether the event also triggers a message.
QUOTE callback and FXTRANSFER callback can't resolve their own anchor from their
body — each looks up an id-map entry its own request/prepare leg wrote, with a
bounded retry (one generalized mechanism, `IdMapNamespace`, not duplicated per
event type). Anchor field paths were confirmed directly with the MLA developer
after the corridor capture alone proved ambiguous (a single Kafka record can
carry both an ISO-transformed and an FSPIOP-native rendering side by side). Built and fully tested (including against real
ValKey, not just `ioredis-mock`).

**Metrics:** a separate Prometheus scrape endpoint
(`GET /metrics` on its own listener, `METRICS_PORT`, default `9464`) —
plain HTTP, deliberately not a route on the ingress Fastify instance.
CCH's confirmed monitoring stack is Prometheus/Grafana/Loki/Tempo/Mimir
(System Deployment IDD §10); Prometheus scrapes over the cluster-internal
network, never through Nginx, so this listener relies on network
segmentation rather than a cert check — the ingress listener itself now
follows the same posture (see "Ingress" above).
Verified against a real container: confirmed listening, confirmed serving
real Prometheus exposition format, confirmed the main ingress port has no
`/metrics` route (a genuinely separate instance, not just a separate path).

**Startup sweep:** on boot, PPA finds any `pending`
write-ahead entries left over from a crash (PPA died after acking MLA but
before finishing processing) and auto-resumes them, bounded by a retry
budget (`WRITE_AHEAD_MAX_ATTEMPTS`) before falling to the DLQ. This is
distinct from the _manual_ DLQ replay, which is for entries that are
genuinely broken, not merely crash-orphaned.

**Pipeline wiring:** `pipeline.service.ts`'s
`processEnvelope` is the one real post-persist stage, shared by both live
traffic and the startup sweep's `reprocess` hook: correlate/merge →
classify the trigger → domestic/cross-border discrimination for
TRANSFER → field-mapping for whichever message type the trigger
produces (pain.001/pain.013/pacs.008/pacs.002) → local
validation against the pinned Tazama schema, plus the pacs.008
field-completeness check → real dispatch to TMS. One
handler per `{eventType, msgType}` pair (`resolveTranslationHandler`), each
owning its own terminal outcome end to end. The idempotency claim is
claimed (and released on failure) immediately around the real send, inside
`dispatch.service.ts`'s `dispatchToTms`, since it guards sent messages rather than decided-to-process ones (FSD §6.6). Every outcome now
resolves or dead-letters the write-ahead entry: a local-validation failure
is a genuine, immediate dead-letter (`LOCAL_VALIDATION_FAILED`) - it would
fail identically on every retry; a TMS 4xx or exhausted 5xx/timeout retries
is also a genuine dead-letter (`TMS_CLIENT_ERROR`/`TMS_DELIVERY_FAILED`); a
successful send resolves the entry, and - for pacs.008/pacs.002 specifically

- writes the identifier back / clears the leg's ValKey state per FSD §6.4.4. The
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

| Variable                                             | Default                                                | Purpose                                                                                                  |
| ---------------------------------------------------- | ------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `FUNCTION_NAME`                                      | `payment-platform-adaptor`                             | Logger service name                                                                                      |
| `NODE_ENV`                                           | `dev`                                                  | `dev`/`test`/`production`                                                                                |
| `HOST` / `PORT`                                      | `0.0.0.0` / `3002`                                     | Bind address — plain HTTP; restrict externally to Nginx only (see Ingress above)                         |
| `LOG_LEVEL` / `LOG_PRETTY`                           | `info` / `false`                                       | pino logging                                                                                             |
| `PG_HOST`/`PORT`/`USER`/`PASSWORD`/`DATABASE`        | `localhost`/`5432`/`ppa`/`ppa`/`ppa`                   | Write-ahead/DLQ store (PostgreSQL)                                                                       |
| `PG_SSL`                                             | `false`                                                | Enable TLS to Postgres                                                                                   |
| `PG_POOL_MAX`                                        | `10`                                                   | Connection pool size                                                                                     |
| `WRITE_AHEAD_MAX_ATTEMPTS`                           | `3`                                                    | Startup sweep's auto-resume budget before dead-lettering                                                 |
| `CACHE_HOST`/`PORT`/`PASSWORD`/`DB`                  | `localhost`/`6379`/-/`0`                               | ValKey — correlation cache                                                                               |
| `CACHE_CORRELATION_TTL_SECONDS`                      | `300`                                                  | Correlation-state TTL (static default, not the FSD's real formula — see below)                           |
| `CACHE_PARK_THRESHOLD_SECONDS`                       | `30`                                                   | park an in-progress leg when its ValKey TTL drops to/below this many seconds                             |
| `CACHE_PARK_SCAN_INTERVAL_MS`                        | `10000`                                                | how often the TTL-expiry monitor scans for at-risk legs                                                  |
| `METRICS_HOST`/`METRICS_PORT`                        | `0.0.0.0`/`9464`                                       | Prometheus scrape endpoint — separate listener, no mTLS                                                  |
| `TMS_BASE_URL`                                       | `https://localhost:9443`                               | Tazama TMS base URL PPA dispatches assembled messages to                                                 |
| `TMS_MTLS_CERT_PATH`/`_KEY_PATH`/`_CA_PATH`          | `certs/ppa-client.{crt,key}`/`certs/tms-server-ca.crt` | PPA's own _outbound_ mTLS identity when calling TMS — the only mTLS PPA itself still runs                |
| `TMS_TIMEOUT_MS`                                     | `5000`                                                 | Per-attempt request timeout                                                                              |
| `TMS_RETRY_MAX_ATTEMPTS`/`_BASE_DELAY_MS`            | `3`/`1000`                                             | PPA→TMS send retry/backoff — placeholder numbers pending FSD confirmation                                |
| `TMS_BREAKER_FAILURE_THRESHOLD`/`_RESET_INTERVAL_MS` | `5`/`30000`                                            | PPA→TMS circuit breaker trip threshold / half-open re-probe interval                                     |
| `TMS_AUTH_LOGIN_URL`/`_USERNAME`/`_PASSWORD`         | -                                                      | auth-service login (FSD §6.6) — PPA's real bearer-token chain, not talking to Keycloak directly          |
| `TMS_AUTH_FALLBACK_TTL_MS`                           | `300000`                                               | Defensive-only fallback if the issued token's own `exp` claim can't be decoded                           |
| `OPERATOR_HOST`/`OPERATOR_PORT`                      | `0.0.0.0`/`3010`                                       | operator-replay listener bind address — plain HTTP; restrict externally to trusted operator tooling only |
| `DLQ_RETENTION_DAYS`/`DLQ_PURGE_INTERVAL_MS`         | `90`/`86400000`                                        | 90-day DLQ retention — also governs `parked_correlation`'s retention one policy for both                 |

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
at Nginx, in front of PPA — see "Ingress" above), so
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
runs its own any more, see "Ingress" above and its
same reasoning), so a browsable page isn't the right fit here — the
schema file itself is the reference.

**Postman collection:** `postman/cch-ppa.postman_collection.json` — import
directly into Postman. Three groups: PPA's own health/ingress endpoints;
the local Tazama test stack (`../deploy`) — a login request that
auto-captures the returned token into a collection variable
(`{{tazamaToken}}`), and a sample `POST /v1/evaluate/iso20022/pacs.002.001.12`
that reuses it; and the operator-replay endpoint (`{{operatorBaseUrl}}`,
`{{dlqReplayId}}`/`{{dlqReplayMsgType}}` collection variables) — plain HTTP
now, no client certificate needed.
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
(Prometheus, default 9464), and `OPERATOR_PORT` (operator-replay,
default 3010). The `./certs`
mount is now only for PPA's outbound mTLS to TMS — neither inbound
listener uses it any more (see "Ingress" above and
the operator listener's same reasoning).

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
rather than in CI.

A `pre-push` Husky hook (`.husky/pre-push`) runs `npm test` before every
push.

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
