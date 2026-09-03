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

- [ ] Implement the step-1 reachability check ahead of any other processing
- [ ] Implement the atomic write-ahead persist and the durable-ack gate before returning 200
- [ ] Implement the write-ahead entry's lifecycle (clear on success, mark failed on dead-letter)
- [ ] Write tests (Jest, 95% coverage target) covering: both dependencies up, either down, a write failure after a successful reachability check, and confirming MLA doesn't advance its offset on a 503
- [ ] Confirm the write-ahead store technology once the hosting-location decision lands (FSD §4.7), sized for peak TPS (125), not just sustained

## Scripts

| Command                                       | Purpose                                 |
| --------------------------------------------- | --------------------------------------- |
| `npm run dev` / `npm run build` / `npm start` | Run in dev, compile, run compiled build |
| `npm test`                                    | Run Jest test suite                     |
| `npm run lint` / `npm run fix`                | Check / auto-fix lint & format issues   |
