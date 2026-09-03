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

**Implemented today:** the ingress boundary (US-PPA-01) and the write-ahead
durability layer (US-PPA-02), including an auto-resume sweep addendum. See
[Todos](#todos) for the exact per-story breakdown, including what's
intentionally deferred and why.

**Not yet implemented:** the actual processing pipeline (Epic 7 — validate,
dedupe/classify, correlate, translate to ISO 20022, send to TMS). Every
inbound envelope is durably persisted and acknowledged, but nothing yet reads
it back out and forwards it to TMS — that's the biggest gap between "what
this README describes as PPA's job" and "what's running right now."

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
│   └── cache.ts             # ValKey reachability probe (ioredis)
├── services/
│   ├── health.service.ts    # Liveness/readiness logic
│   └── write-ahead.service.ts  # Persist, resolve, dead-letter, startup sweep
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

**Startup sweep (addendum to US-PPA-02):** on boot, PPA finds any `pending`
write-ahead entries left over from a crash (PPA died after acking MLA but
before finishing processing) and auto-resumes them, bounded by a retry
budget (`WRITE_AHEAD_MAX_ATTEMPTS`) before falling to the DLQ. This is
distinct from US-PPA-15's *manual* DLQ replay, which is for entries that are
genuinely broken, not merely crash-orphaned.

## Configuration

All configuration is environment-driven (`src/config.ts`), resolved once at
boot; a missing *required* variable fails startup rather than failing at
first use. Copy `.env.template` to `.env` and adjust for local development.

| Variable                    | Default                       | Purpose                                                              |
| ---------------------------- | ------------------------------ | ---------------------------------------------------------------------- |
| `FUNCTION_NAME`               | `payment-platform-adaptor`     | Logger service name                                                    |
| `NODE_ENV`                    | `dev`                          | `dev`/`test`/`production` — gates `DOCS_INSECURE_HTTP`                 |
| `HOST` / `PORT`               | `0.0.0.0` / `3002`              | Bind address                                                           |
| `LOG_LEVEL` / `LOG_PRETTY`    | `info` / `false`               | pino logging                                                           |
| `MTLS_CERT_PATH`/`_KEY_PATH`  | `certs/ppa-server.{crt,key}`   | PPA's own server certificate/key                                       |
| `MTLS_CA_PATH`                | `certs/mla-client-ca.crt`      | CA (or single leaf) MLA's client cert must chain to                    |
| `DOCS_INSECURE_HTTP`          | `false`                        | **Dev only.** Serves plain HTTP, no mTLS on any route — refused outside `NODE_ENV=dev`. See below. |
| `PG_HOST`/`PORT`/`USER`/`PASSWORD`/`DATABASE` | `localhost`/`5432`/`ppa`/`ppa`/`ppa` | Write-ahead/DLQ store (PostgreSQL) |
| `PG_SSL`                      | `false`                        | Enable TLS to Postgres                                                 |
| `PG_POOL_MAX`                 | `10`                           | Connection pool size                                                   |
| `WRITE_AHEAD_MAX_ATTEMPTS`    | `3`                            | Startup sweep's auto-resume budget before dead-lettering               |
| `CACHE_HOST`/`PORT`/`PASSWORD`/`DB` | `localhost`/`6379`/-/`0` | ValKey (reachability probe only, so far)                               |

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
mTLS on *every* route, not just the docs — there's no per-route TLS in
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
durably `pending` because PPA crashed *after* acking MLA but *before*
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

What ajv's rejection *didn't* do, though, and what this story actually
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
- [ ] 🚩 NOTED: the FSD is internally inconsistent on this exact point — §5.6 states the 4xx→advance-offset behaviour plainly, but §12 Open Item #8 simultaneously lists the same question as unconfirmed between CCH and Paysys. The *design* is clear and safe; it just lacks final stakeholder sign-off in the source document. Nothing to build differently here — flagging for whoever tracks FSD sign-off.

### US-PPA-04 — Enforce Idempotency Before Translation

- [ ] Implement the atomic check-and-set against the write-ahead store, keyed on `{id}:{isoMessageType}`
- [ ] Confirm the TTL is long enough to cover the widest plausible re-delivery window across all event types, not just the transfer leg
- [ ] Write tests (Jest, 95% coverage target) covering: first event of a given pair processed, a repeat dropped for every event type (including a transfer terminal-state repeat with a different `TxSts` value), and a concurrent-replica race on the same pair
- [ ] 🚩 DEFERRED: confirming with the Mojaloop Partner whether conflicting terminal states can actually occur on COMESA's DRPP — external/upstream confirmation, not resolvable from this repo

## Scripts

| Command                | Purpose                                              |
| ----------------------- | ------------------------------------------------------ |
| `npm run build`         | Compile TypeScript → `build/`                          |
| `npm start`              | Run the compiled build (`node -r dotenv/config build/index.js`) |
| `npm test` / `npm run test:watch` | Run the Jest suite (coverage enforced) / watch mode |
| `npm run lint` / `npm run fix` | Check / auto-fix lint & format issues            |
| `npm run curl:mtls` / `npm run curl:mtls:reject` | Manually verify the real mTLS handshake (needs a running server, see [Local Development](#local-development)) |
| `npm run clean`          | Remove `build/`, `node_modules/`, `coverage/`, lockfile |
