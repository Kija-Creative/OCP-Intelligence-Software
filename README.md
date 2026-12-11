# OCP Intelligence (internal name)

> **Naming:** "OCP Intelligence" is the internal product name. Clients (studio staff and members) see the studio's own logo and name, never this title. See `docs/BRANDING.md` for the naming policy and how to add the real logo.

Multi-tenant fitness **loyalty, retention, occupancy-optimisation and revenue-intelligence** platform by **Kija Creative**. First tenant: **Oak Cliff Pilates** (three Dallas studios). Arketa stays the system of record; OCP Intelligence supplements it.

> **Honest status:** a complete, tested *demonstration* build. It has **not** been connected to a live Arketa account, Supabase project, Vercel, Resend, Twilio or Apple/Google Wallet (no credentials or network access were available). Mock vs live is labelled everywhere in the UI. See `IMPLEMENTATION_STATUS.md` for exactly what is verified and what remains.

## What it does
* **Loyalty**: digital stamp cards (verified attendance only), milestone rewards, double-stamp promotions, staff redemption desk with simultaneous-scan protection, append-only ledger with compensating corrections.
* **Retention**: explainable 0-100 risk score against each member's own attendance rhythm (not a validated churn predictor).
* **Occupancy**: reserved vs attended occupancy, heatmaps, a week-at-a-glance class-fill grid, quiet-class detection and a bonus-stamp campaign engine.
* **Win-back**: a daily job drafts a personalised win-back campaign (for approval) for members who just lapsed. The whole strategy is in `docs/RETENTION_PLAYBOOK.md`.
* **Campaigns**: lifecycle with manual approval, explained recipient eligibility, randomised holdouts, budgets, consent/frequency/quiet-hours enforcement, capacity re-check at send time, holdout-based lift reporting with honest reliability labels.
* **Integrations**: Arketa read-only provider (only the spec-verified route hard-coded; mapping explicit), CSV import, sync engine with checkpoints/backoff, Resend/Twilio adapters + signed webhooks, Apple/Google Wallet.

## Quick start (demonstration mode: no accounts needed)
```bash
npm install
npm run dev            # http://localhost:3000, first request seeds ~30-35 s of synthetic data
```
Open `/login` and pick a demo account (Owner, Administrator, Manager, Front desk, Analyst). The member portal is reached from the **Demo tools** page (public enrollment) or the *Demo members* list on `/member/signed-out`. Demo auth and data exist only outside production or with `DEMO_MODE=true`; a production build with no auth provider shows "Sign-in is not configured".

## Scripts
| | |
|---|---|
| `npm run lint` / `typecheck` / `test` / `build` | quality gates (all must pass) |
| `npm run test:pg` | the integration suite on a real Postgres (`TEST_DATABASE_URL`): true concurrent connections |
| `npm run test:e2e` | Playwright (desktop + mobile: workflow, responsive layout, axe accessibility) against the production build in demo mode (`npm run build` first; `PW_CHROMIUM_PATH` selects an installed Chromium). See `TESTING.md` |
| `npm run db:migrate` · `db:seed` · `db:reset` | migrations; synthetic seed (development only); rebuild local demo DB |
| `npm run org:create` | bootstrap a real tenant (production first-run / new customer) |
| `npm run import:csv` · `program:activate` · `staff:add` · `messaging:set` | beta tools: load a member cohort from CSV exports, take the loyalty program live, add staff, switch email to live. Runbook: `docs/BETA.md` |
| `npm run job:run` | worker entry for the durable job queue |

## Documentation map
`IMPLEMENTATION_STATUS.md` (read first) · `CLAUDE.md` (project rules) · `ARCHITECTURE.md` · `DATABASE.md` · `INTEGRATIONS.md` · `BUSINESS_RULES.md` · `SECURITY.md` · `TESTING.md` · `DEPLOYMENT.md` · `COST_MODEL.md` · `docs/` (beta runbook, retention evidence, retention playbook, branding and naming, staff guide, activation checklist, pilot plan, CSV formats, executive reporting).

## Safety posture
No real customer messages, no writes to Arketa, no purchases, no real member data during development. Live behaviour requires explicit configuration: `LIVE_ARKETA_ENABLED`, `MESSAGING_ENABLED` + a live connection + credentials (+ the per-organization promotional switch), `WALLET_LIVE_ENABLED` + credentials.
