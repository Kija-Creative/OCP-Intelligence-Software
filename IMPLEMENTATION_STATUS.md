# IMPLEMENTATION_STATUS

_Update this file after every completed phase. It is the first thing to read when continuing earlier work._

## Honest summary
OCP Intelligence is a **complete, tested demonstration build** of Phases A–D plus most of Phase F. It runs end to end on an embedded Postgres (PGlite) with synthetic data and **mock providers**. It has **not** been connected to any live service and **has not been deployed**:

* No Arketa account or API key: the adapter is implemented and tested against fixtures, but **every Arketa field mapping is UNVERIFIED** (arketa.com was blocked from the build environment, so the OpenAPI spec and docs were never read). Nothing has been guessed; the adapter refuses to run an unverified mapping.
* No Supabase project, Vercel project, Resend, Twilio, Apple Wallet or Google Wallet credentials. Those code paths are tested with doubles and locally generated certificates/keys only.
* The source lives in the GitHub repository `Kija-Creative/OCP-Intelligence-Software` (branch `main`, full history). Nothing has been deployed from it.

## Last verified state
| Gate | Result |
|---|---|
| `npm run lint` | clean |
| `npm run typecheck` | clean |
| `npm run test` (PGlite) | **37 files, 808 tests pass** |
| Same suite on **real Postgres 16** (`TEST_DATABASE_URL`) | **808 / 808 pass** (re-run on the final tree against a local throwaway Postgres 16) |
| `npm run build` | exit 0, 45 routes |
| `npm audit` | 0 vulnerabilities |
| Playwright `workflow.spec` (15-step journey) | pass, desktop |
| Playwright `layout.spec` | 12 / 12 pass (20 staff routes + member + public, desktop and Pixel 7, no horizontal overflow, no internal product name on any page) |
| Playwright `branding.spec` (logo setting) | pass, desktop |
| Playwright `freed-spot.spec` | pass, desktop |
| Playwright `a11y.spec` (axe-core WCAG 2.1 A/AA) | 4 / 4 pass (every staff route, member portal, public pages; desktop and mobile) after fixing one finding |

Detailed commands and coverage map: `TESTING.md`.

## Phase checklist
| Phase | Scope | State |
|---|---|---|
| **A Foundation** | scaffold, migrations 0001–0010, RLS on every tenant table (test-enforced), DB layer (pg + PGlite), auth + sessions (demo and Supabase paths), permissions, audit log, logging with redaction, env validation, seed, cross-tenant security tests, documentation set | ✅ done |
| **B Functional demo** | management dashboard (overview, studios, classes, members, retention, loyalty, rewards desk, revenue, reports + CSV exports, settings), member portal (card, rewards, redeem with QR token, history, preferences, wallet preview), public enrollment, loyalty engine, redemption, occupancy analytics, explainable retention score | ✅ done |
| **C Automation** | campaigns (create, preview eligibility, approve, send via mock), quiet-class detection and auto-drafts (manual approval), win-back, consent/suppression/frequency/quiet-hours enforced at send time, holdouts, attribution + lift with CI and reliability labels, durable job queue + `/api/cron/tick`, templates, automations page, operator job dashboard | ✅ done |
| **D Integrations** | Arketa read-only provider (mapping unverified), sync engine (checkpointed, resumable, dead-letter), CSV import, Resend + Twilio adapters (signature verification, mock-by-default gating), Apple PassKit (signed pass, web service, APNs) and Google Wallet (JWT) | ✅ built and tested with doubles; ❌ **no live verification** |
| **E Expansion** | intro-offer conversion, referral engine, last-minute vacancy alerts, detailed financial analysis, richer multi-tenant branding | 🟡 **partly built:** last-minute vacancy is built as **freed-spot offers** (below). **Not built:** intro-offer conversion, referrals, detailed financial analysis. `evaluate_intro_offers` and `evaluate_referrals` jobs exist as stubs that report `skipped` (shown as "skipped", never as success); the referrals page is a labelled stub. Basic revenue/cost reporting and per-org branding (name, colours, support contact) exist. |
| **F Validation** | full test gates, real-Postgres run, e2e, responsive layout, axe accessibility | ✅ done (see gaps below) |
| **G Deployment readiness** | `vercel.json` (cron every 5 min), `.github/workflows/ci.yml`, `.env.example`, `DEPLOYMENT.md`, `docs/ACTIVATION.md`, org bootstrap script (`npm run org:create`) | ✅ prepared; ❌ **nothing deployed, no deployment claimed** |

## Retention strategy (three plays, see `docs/RETENTION_PLAYBOOK.md`)
Modelled on the owner's reference reel: never discount, reward consistency.
1. **Two rewards on one card** (stamp card, mid-card and end-card rewards): built from the start; rewards are configurable (Loyalty → Program settings).
2. **Automatic win-back**: NEW. Daily job `evaluate_win_back` drafts one win-back campaign per day for members 7 to 14 days since their last class, each paired with an open class matching their usual studio/weekday/hour/instructor. It waits for an owner or administrator to approve; nothing is sent from the scheduler. Unapproved drafts are superseded the next day; empty runs leave nothing behind. Auto-approval is deliberately not built.
3. **Quiet-class push with double stamps**: built (hourly `evaluate_quiet_classes`, bonus only for invited members). NEW: **Week at a glance** grid on the Classes page (start times by day, dots for spots, amber for quiet classes).
Gaps against the reel: the win-back wording is the standard template, not the reel's one-liner; the stamp card is a web page, not a wallet pass; no live studio data until the Arketa mappings are verified, so every date and class availability shown is synthetic.

4. **Freed-spot offers** (idea from the owners): NEW. A late cancellation or call-in cancellation drafts a "Spot opened" offer (double stamps for invitees, never the canceler, skipped when there is a waitlist). Invitees are likely takers only (their usual day and hour, or their favorite instructor is teaching, recently active), ranked best first and invited in waves until it is too late to book. Approval is manual by default; an administrator may switch on automatic sending (Settings → Occupancy, off by default). This also delivers the "last-minute vacancy alert" from Phase E. The app cannot waive late-cancel fees (it never writes to Arketa); that is an Arketa policy. Detection depends on an UNVERIFIED Arketa mapping (late-cancel flag or cancellation time).

## Beta tooling (a real, working version for a chosen group of members)
Added for beta testing with real members, all runnable from PowerShell and covered by tests (`tests/integration/beta-tools.test.ts`): `npm run import:csv` (loads a cohort from Arketa CSV exports; only people in `clients.csv` are imported), `program:activate` (a draft program cannot be edited or joined, so it must be taken live with real rewards and terms), `staff:add`, `messaging:set` (email mock/live), a working `job:run`, and `scripts/use-database.ps1` (hidden entry of the database address). Smoke-tested end to end on a real Postgres 16: migrate, organization, import with rejections reported, program activation, staff, and the app booting in non-demo mode (health `database: pg`, `data: live`, enrollment page showing the real rewards, identical response for a listed member and a stranger). **Not verified:** sign-in against a live Supabase project, live Resend delivery, and the Arketa API. Full steps and limits: `docs/BETA.md`. What a beta can and cannot prove: `docs/RETENTION_EVIDENCE.md`.

## Branding (client-facing identity)
* "OCP Intelligence" is **internal only**. Page titles, headers, sign-in, member portal, enrollment page and message links now use the studio's own identity (`BrandMark`: logo when configured, otherwise the studio name). An e2e check fails if the product name appears on any staff, member or public page.
* **The OCP logo has not been applied because the file was not available** (website unreachable; no logo in any accessible repository). Nothing was drawn or approximated. Drop it at `public/brand/ocp-logo.svg` (or `.png` / `.webp`) and rebuild, or set Settings → Branding → Logo. Details and the remaining logo-less surfaces (Apple pass artwork, favicon): `docs/BRANDING.md`.

## Next actionable task
Phase E (unblocked, needs no credentials): intro-offer conversion tracking → referral engine → financial analysis (vacancy alerts are done as freed-spot offers). Start with migrations (referral and intro-offer tables are not in the schema yet), then module services, jobs, UI, tests. Do not claim Phase E from the existing job stubs.

## Known issues and gaps
* **Arketa mappings unverified.** Do not enable `LIVE_ARKETA_ENABLED` until each mapping in `src/modules/arketa/mapping.ts` is checked against the real spec and a read-only `probe()` (returns key names only) has been run against a real account.
* `member_eligibility` on promotions supports only `campaign_recipients`.
* The sync's `coalesce` can overwrite a member's chosen preferred studio with the studio-system value.
* Studio managers can see all members organisation-wide (not only their studios).
* Rate limiting is per instance (in-memory); use Vercel WAF or a shared store before launch.
* No strict CSP (baseline security headers only); MFA is a Supabase Auth setting that is not configured.
* Live Resend/Twilio use environment credentials only (single tenant).
* Bonus-stamp campaigns can target members who are not enrolled in loyalty (they simply earn nothing until they enroll).
* Opt-out handling is duplicated between `notifications/consent.ts` and `notifications/inbound.ts`.
* The retention formula text on the retention page is hand-mirrored from `retention/scoring.ts`; change both together.
* The first request after a cold start seeds the demo dataset (~30–35 s). Demo only.
* The retention score is an explainable heuristic checked against synthetic cases, **not a validated churn predictor**. Campaign lift is observational unless a randomised holdout is significant; the UI says so.
* Exports are audited and capped at 50,000 rows. The front-desk redemption studio must be one of the staff member's own studios.
* Automated accessibility checks cover only what axe can detect; no manual keyboard or screen-reader pass, no load/performance test and no penetration test has been done.

## Blocked integrations and environment limits
| Item | Blocker |
|---|---|
| Arketa OpenAPI/docs/MCP | `arketa.com` and `help.arketa.com` not reachable from the build environment |
| Reference repositories | not inspected (not reachable) |
| Supabase, Vercel | no project or access |
| Apple / Google Wallet | no certificates or issuer account (passes are never presented as functional without them) |
| Resend, Twilio | no accounts (Twilio also needs A2P 10DLC registration before US SMS) |
| Studio website (oakcliffpilates.com) | not reachable from the build environment; branding uses configurable defaults. The existing OCP website repository was not touched. |

## Required owner actions
1. Allow `arketa.com` and `help.arketa.com` for the build environment, or supply the OpenAPI JSON, so mappings can be verified.
2. In the GitHub repository, protect `main` (require PR review and the CI checks in `.github/workflows/ci.yml`); this needs admin rights (`DEPLOYMENT.md` §1).
3. Provide: Supabase project, Vercel access, Arketa API key + partner ID (read-only use only), Apple/Google Wallet credentials, Resend and Twilio accounts.
4. Decide, and enable only deliberately: `MESSAGING_ENABLED` and the per-organization **promotional sending** switch (default off). No real message has been or will be sent before an administrator enables them.
5. Approve production activation using `docs/ACTIVATION.md`.
6. **Vercel deployment (not done):** the deployment token was not provided, so nothing is deployed. The repo is ready (`DEPLOYMENT.md` §3, "Quickest preview"): import it into Vercel yourself, or add a Vercel token in the environment's settings and ask again. A 5-minute cron needs a Pro team.
7. **Provide the OCP logo file** (SVG or transparent PNG, 400 px+ wide; plus Apple Wallet PNG artwork and a favicon if wanted).

## Behaviours worth knowing when continuing
* "Run scheduler now" (Settings, and the demo tools page) **forces** a fresh run of every recurring job even within the same 15-minute bucket (`scheduleRecurringJobs(..., { force: true })`); the periodic tick stays once-per-bucket and idempotent.
* Quiet-class bonus stamps apply only to members who received that campaign (`member_eligibility = {"campaign_recipients": true}` on the campaign's promotion), enforced when a reservation is enrolled in promotions.
* `current_memberships` is granted `select` to `authenticated` (migration `0009`); membership snapshot priority is active > frozen > other.
* Dashboard "Demo tools" page (demo organizations only, `settings.manage`): simulate enrolment candidates, attendance, bookings, classes held, and scheduler runs. Every record it writes has `source = 'demo'`; it refuses to run on a non-demo organization.

## Last successful build
`npm run build` exit 0 on the current tree (45 routes), after the final accessibility fix (`ScrollRegion`).
