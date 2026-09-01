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

## Scripts

| Command                                       | Purpose                                 |
| --------------------------------------------- | --------------------------------------- |
| `npm run dev` / `npm run build` / `npm start` | Run in dev, compile, run compiled build |
| `npm test`                                    | Run Jest test suite                     |
| `npm run lint` / `npm run fix`                | Check / auto-fix lint & format issues   |
