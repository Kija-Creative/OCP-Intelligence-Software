# DEPLOYMENT

**Status: not deployed.** No Vercel or Supabase access existed while building. Everything below is the exact procedure; nothing here has been executed against a hosted environment, and no deployment is claimed.

## Environments
| | Local | Preview (Vercel) | Production (Vercel) |
|---|---|---|---|
| Database | embedded PGlite (`npm run dev`) or any Postgres via `DATABASE_URL` | a **non-production** Supabase project | production Supabase project |
| Auth | demo sign-in (no Supabase vars) | Supabase Auth (preview project) | Supabase Auth |
| Data | synthetic demo seed | synthetic seed only (`ALLOW_DEMO_RESET`) or empty | **real data only, never the demo seed** |
| Messaging | mocks | mocks | mocks until activation, then live per `docs/ACTIVATION.md` |
| Arketa | mock | mock | `mock` → read-only `live` after activation |
Never set `DEMO_MODE` or `ALLOW_DEMO_RESET` on production.

## 1. Repository
No `ocp-intelligence` repository existed under the Kija Creative GitHub organization and this build session could not create one. A complete local git history is included. To publish:
```bash
gh repo create Kija-Creative/ocp-intelligence --private --source=. --remote=origin   # verify org access first
git push -u origin main
# then protect main: require PR review + the CI checks in .github/workflows/ci.yml (needs admin rights)
```

## 2. Supabase (non-production first)
1. Create a project (US region). Enable **PITR/daily backups** on production (Pro plan).
2. Apply migrations: set `DATABASE_URL` to the project's **direct** connection string, then `npm run db:migrate`. The runner detects `supabase.co`/`supabase.com` and does **not** apply the local shim. Alternatively `supabase db push`.
3. Auth → create users (invite), enable email confirmation and **MFA**. Redirect URLs: your preview/production origins.
4. Create the first organization (production first-run; the demo seed must not be used):
   `npm run org:create -- --slug oak-cliff-pilates --name "Oak Cliff Pilates" --owner-user-id <auth user uuid> --owner-email <email> --owner-name "<name>"`
   It creates the tenant with promotional sending OFF, mock connections, and a **draft** loyalty program for review.
5. In Settings: business address, support email, verified schedule/membership URLs (https; only allow-listed hosts are ever linked), reward costs.

## 3. Vercel
1. Import the repo into the shared Kija Creative team. Framework: Next.js (Node 22).
2. Environment variables per `.env.example` for Preview and Production separately. **Server secrets must not be `NEXT_PUBLIC_*`.** Required in production: `NEXT_PUBLIC_APP_URL`, Supabase URL/anon key/`DATABASE_URL`, `CRON_SECRET`, `APP_ENCRYPTION_KEY` (≥ 32 random chars; rotating it invalidates outstanding links and stored integration config).
3. **Cron:** `vercel.json` schedules `GET /api/cron/tick` every 5 minutes. Vercel sends `Authorization: Bearer $CRON_SECRET` automatically when `CRON_SECRET` is set. **Plan limits:** Hobby allows only daily crons; use Pro (or an external scheduler hitting the same endpoint) for the 5-minute cadence. Each tick is bounded (≤ 45 s); unfinished work continues on the next tick, so slower plans only delay, never lose, work.
4. **Long jobs:** the endpoint processes a bounded batch per invocation using a durable lease-based queue. If volume outgrows that, run `npm run job:run` as a worker (any long-lived host) against the same database; no code change.
5. Demonstration preview deployments without Supabase use the in-memory PGlite database: single instance, data resets on cold start and the first request takes ~30 s to seed. Fine for design review, not for shared demos: use a Supabase preview project for those.

## 4. Verify after deploy (do not skip)
Sign-in; `/api/health` (database + mode flags); dashboard renders with real figures; member portal via a secure link; API routes; `GET /api/cron/tick` → 401 without the secret and 200 with it; mock communications reach `notifications`; mobile layout; build time. Record results in `IMPLEMENTATION_STATUS.md`.

## 5. Rollback
Vercel instant rollback for code. Migrations are forward-only: ship additive changes, and restore from PITR for data incidents.
