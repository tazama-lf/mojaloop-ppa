# cch-ppa

Payment Platform Adaptor (PPA) for the COMESA Clearing House.

## Overview

PPA sits between the Mojaloop Adaptor (MLA) and Tazama's Transaction Monitoring
Service (TMS). It receives Mojaloop payment-lifecycle events (Quote, FX Quote,
Transfer, FX Transfer) from the MLA, durably persists each event before
acknowledging it, deduplicates and classifies incoming events, correlates
related events into a single transaction state, translates that state into
Tazama's ISO 20022 message set (`pain.001`, `pain.013`, `pacs.008`,
`pacs.002`), validates the result against Tazama's pinned schemas, and
dispatches it to TMS with retry and circuit-breaking.

In short: **Mojaloop event → validate → dedupe/classify → correlate →
translate to ISO 20022 → validate → send to TMS.**

## Status

Early scaffold — project structure, linting, testing, and pre-commit hooks
are set up; core PPA logic is in progress.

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

## Scripts

| Command                                       | Purpose                                 |
| --------------------------------------------- | --------------------------------------- |
| `npm run dev` / `npm run build` / `npm start` | Run in dev, compile, run compiled build |
| `npm test`                                    | Run Jest test suite                     |
| `npm run lint` / `npm run fix`                | Check / auto-fix lint & format issues   |
