# IMPLEMENTATION_STATUS

_Last updated: see git log. Keep this file current after every phase._

## Last verified completed phase
**Phase A (Foundation) — partially verified.** See checklist below.

## Next actionable task
Retention engine (`src/modules/retention`) → occupancy analytics → campaigns/notifications/jobs → auth + dashboard/member UI.

## Phase checklist
| Phase | Item | State |
|---|---|---|
| A | Project scaffold, deps audited (joi override, 0 vulns) | ✅ done |
| A | Migrations 0001–0008 (tenancy, studio data, loyalty, comms, intelligence, integrations, indexes, evaluations) | ✅ done, applied on PGlite + Postgres 16 |
| A | RLS on every tenant table (test-enforced) | ✅ done |
| A | DB layer (pg + PGlite), actor contexts | ✅ done |
| A | Synthetic seed (3 studios, 249 classes/wk, 520 members, runs real loyalty engine) | ✅ done (~28 s on PGlite) |
| A | Authentication + sessions (demo + Supabase) | ⬜ todo |
| A | Cross-tenant security tests | ⬜ todo |
| A | Documentation set (ARCHITECTURE, DATABASE, INTEGRATIONS, …) | ⬜ todo |
| B | Loyalty engine, reward issuance, redemption | ✅ done + tested (62 tests, both engines) |
| B | Retention scoring | ⬜ todo |
| B | Occupancy analytics | ⬜ todo |
| B | Management dashboard, member portal | ⬜ todo |
| C–G | Campaigns, jobs, integrations, expansion, validation, deployment | ⬜ todo |

## Test results
- `npm run test` (PGlite): 62 passing (unit 24, integration 38).
- Real Postgres 16 (`TEST_DATABASE_URL`), integration suite: 38 passing ×3 runs.
- Lint / typecheck / build: **not yet run** on the full tree.

## Known issues
- None open.

## Blocked integrations / environment limits
- **arketa.com is blocked by this sandbox's network policy** (proxy 403 / DNS). The Arketa OpenAPI spec, developer docs and `help.arketa.com` MCP could not be read. The Arketa adapter must therefore only implement what the product spec states (base URL, bearer auth, `classes?limit=`) and mark everything else *unverified* until the spec is retrievable. Owner action: allow `www.arketa.com` and `help.arketa.com` in the environment's network settings.
- GitHub org `Kija-Creative`: no `ocp-intelligence` repo exists and this session cannot create one → local git repo only.
- No Supabase project, Vercel access, Apple/Google Wallet credentials, Resend or Twilio accounts.

## Required owner actions
1. Allow `arketa.com` / `help.arketa.com` for the build environment (or supply the OpenAPI JSON).
2. Create private repo `Kija-Creative/ocp-intelligence` and add the remote (see DEPLOYMENT.md once written).
3. Later: Arketa API key + partner ID, Supabase project, Apple/Google Wallet credentials, Resend/Twilio accounts.

## Last successful build
Not yet run.
