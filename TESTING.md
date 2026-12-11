# TESTING

Quality gate before any phase is declared done (also run by `.github/workflows/ci.yml`):

```bash
npm run lint && npm run typecheck && npm run test && npm run build
```

plus the Playwright suites below and a run of the integration suite on **real Postgres**.

## Layers

| Layer | Command | What it runs on | Files / tests |
|---|---|---|---|
| Unit + integration | `npm run test` | Vitest, embedded **PGlite** (real Postgres in WASM, in-process, no setup) | 37 files, **808 tests** |
| Same suite, real Postgres | `TEST_DATABASE_URL=postgres://… npm run test:pg` | Postgres 16, one throwaway database per test file | the same 808 tests |
| End-to-end | `npm run build && npm run test:e2e` | Playwright against the **production build** (`next start -p 3100`) in demonstration mode | 5 specs, 19 test runs (desktop + mobile) |
| Dependencies | `npm audit` | | 0 vulnerabilities |

### Why two database engines
PGlite makes the suite zero-config, but it is not Postgres. Running the whole suite on real Postgres 16 found four defects PGlite hid:
microsecond vs millisecond timestamp precision (loyalty evaluation version, wallet "changed since" tag), a stale read that mis-classified the loser of a concurrent redemption, a role-creation race in the local Supabase shim, and the PGlite `rowCount` of 0 for `SELECT`. Run `test:pg` before any release that touches SQL, RLS or concurrency.

`TEST_DATABASE_URL` must point at a server where the role can `CREATE DATABASE` and `CREATE ROLE`; the tests create and drop their own databases and never touch existing data. **Never point it at a database you care about.**

### End-to-end tests
```bash
npm run build
npm run test:e2e                                  # all specs, both projects
npx playwright test workflow.spec.ts --project=desktop
```
* If the browser build bundled with this Playwright version is not installed, set `PW_CHROMIUM_PATH` to an installed Chromium (for example `/opt/pw-browsers/chromium-1243/chrome-linux64/chrome`). CI runs `npx playwright install` and leaves it unset.
* The first request seeds the demo dataset (~30–35 s); specs allow for that. Workers = 1 because they share one demo database.
* If a run is interrupted the server can stay bound to the port: `fuser -k 3100/tcp`.
* Tests call only the in-process demo database and **mock providers**. Nothing can contact a real service.

| Spec | Covers |
|---|---|
| `workflow.spec.ts` | One 15-step journey: staff sign-in → a not-yet-enrolled member enrolls on the public page (generic response) → attendance sync creates stamps → 5-stamp milestone → reward available → front desk redeems → second redemption rejected → quiet class detected, campaign drafted → administrator previews recipients and approves → mock provider records the send → invited member books, class is held, member checks in → bonus stamps issued exactly once → campaign analytics show the direct booking, honestly labelled |
| `layout.spec.ts` | Every staff route (20) renders with an h1, no error boundary, **no horizontal page scroll** at 1360 px and Pixel 7; primary navigation reachable; member portal pages; public enrollment; home/sign-in pages; **the internal product name never appears** on any staff, member or public page; unknown/expired links and private endpoints fail safely (401/405/307) |
| `freed-spot.spec.ts` | Demo tools: a simulated late cancellation produces a "Spot opened" offer that is auto-drafted and **awaiting approval**; automatic sending is off by default |
| `branding.spec.ts` | A logo configured in Settings → Branding replaces the name mark in the dashboard; `javascript:` and other unsafe values are rejected; the setting is restored |
| `a11y.spec.ts` | axe-core WCAG 2.1 A/AA on every staff route (both sizes), member portal pages, public enrollment, login and signed-out screen |

## What the Vitest suites cover

| Area | Files (tests) |
|---|---|
| Loyalty rules and engine | `unit/loyalty-rules` (24), `integration/loyalty` (35): earning rules, cycles, milestones, promotions, caps, reversals, idempotency, concurrent redemption |
| Member portal / enrollment | `unit/portal` (36), `integration/portal` (63): identity check, enumeration resistance, signed links, redemption QR, preferences |
| Retention | `unit/retention` (15): synthetic cadence cases |
| Occupancy | `integration/occupancy` (11), `unit/week-grid` (5: week-at-a-glance grid, local-day placement, quiet rule) |
| Campaigns | `integration/campaigns` (32), `campaigns-actions` (29), `consent` (14), `inbound` (10), `attribution` (11), `win-back-auto` (7: daily automatic win-back draft, idempotency, supersede, consent, tenant scoping), `freed-spot` (24: late-cancel detection, likely-taker targeting, waves and cutoff, auto-send gate, send-time checks), `unit/freed-spot-fit` (10) and `unit/freed-spot-settings` (11) |
| Jobs | `integration/jobs` (15), `sync-jobs` (9): leases, retry/backoff, dead-letter, idempotent scheduling, forced runs |
| Arketa + CSV + sync | `unit/arketa-provider` (30), `unit/csv` (26), `integration/sync` (18): field mapping, unverified-mapping refusal, checkpoints, resumable sync, read-only |
| Live messaging | `unit/live-providers` (25): Resend (Svix) and Twilio signature verification, replay window, mock-by-default gating |
| Wallet | `integration/wallet` (20): PassKit web service, signature verification against OpenSSL, APNs push, Google Wallet JWT |
| Security | `integration/security` (35): cross-tenant read/insert/update/delete, org-move, dual-role users, deactivation, anon role, context leakage; every tenant table has RLS and an org index |
| Reporting and exports | `integration/reporting-*` (185 across five files), `unit/reporting-format` (4): dashboards, permission scoping, audited CSV exports |
| Settings / operations | `integration/beta-tools` (12: CSV cohort import, staff, program activation, messaging switch), `integration/settings` (48), `organizations` (6), `demo-tools` (5), `migrations` (3), `unit/logging` (4), `unit/branding` (23: logo reference validation, client-facing links carry no product name) |

## Not covered (be honest)
* No test has ever talked to a live Arketa, Supabase, Vercel, Resend, Twilio, Apple Wallet or Google Wallet service. Those paths are verified against doubles, fixtures and locally generated certificates/keys only.
* Axe finds only the machine-detectable subset of accessibility problems. A manual keyboard and screen-reader pass has **not** been done.
* No load or performance test has been run. Individual slow queries were found and fixed using the demo dataset (520 members, ~17 k reservations), which is small compared with production history.
* No penetration test.
