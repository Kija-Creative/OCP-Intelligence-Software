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
Never set `DEMO_MODE` or `ALLOW_DEMO_RESET` on a deployment that holds real data (a demonstration-only deployment, see the quick preview below, is the exception).

> **Real beta with real members (Supabase, live email, CSV data):** follow `docs/BETA.md`. The sections below are the general reference.

## 1. Repository
The source is in `https://github.com/Kija-Creative/OCP-Intelligence-Software` (branch `main`, full history).
```bash
git clone https://github.com/Kija-Creative/OCP-Intelligence-Software.git
# then protect main: require PR review + the CI checks in .github/workflows/ci.yml (needs admin rights)
```
Not yet done: branch protection, Vercel project linking, and any deployment.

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

### Quickest preview: demonstration mode, no Supabase
For design review only (synthetic data, mock providers, resets on cold start).
1. Vercel → Add New → Project → import `Kija-Creative/OCP-Intelligence-Software` (Vercel's GitHub app needs access to that repository). Framework Next.js, defaults for build and output. Node 22 is pinned in `package.json`.
2. Environment variables (Preview, and Production if you want the main domain to be a demo too):

| Variable | Value |
|---|---|
| `DEMO_MODE` | `true` (a production build only offers demo sign-in with this) |
| `ALLOW_DEMO_RESET` | `true` (**required**: without it the app refuses to create the demo data, and the sign-in page lists no accounts) |
| `APP_ENCRYPTION_KEY` | generate your own: `openssl rand -base64 48` |
| `CRON_SECRET` | generate your own: `openssl rand -hex 32` |
| `NEXT_PUBLIC_APP_URL` | the deployment's `https://` URL (set after the first deploy, then redeploy) |

`DEMO_MODE` and `ALLOW_DEMO_RESET` belong only on a demonstration deployment like this one. Never set them on a deployment that holds real data.
Do **not** set `DATABASE_URL` or any Supabase variable (they switch the app to real auth and a real database), `MESSAGING_ENABLED`, or any `LIVE_*` flag.
3. **Keep Deployment Protection on** (Vercel Authentication). Demo sign-in has no password: anyone who can open the URL becomes "Demo Owner" of the synthetic data.
4. **Plan check:** `vercel.json` schedules the scheduler every 5 minutes. A Hobby project rejects that and the deployment fails; use a Pro team, or change the schedule to once a day.
5. The first request seeds the demo database (~30 to 35 s). Pages are allowed 60 s (`maxDuration` in `src/app/layout.tsx`); each new serverless instance seeds its own copy, so state is per instance.

## 4. Verify after deploy (do not skip)
Sign-in; `/api/health` (database + mode flags); dashboard renders with real figures; member portal via a secure link; API routes; `GET /api/cron/tick` → 401 without the secret and 200 with it; mock communications reach `notifications`; mobile layout; build time. Record results in `IMPLEMENTATION_STATUS.md`.

## 5. Rollback
Vercel instant rollback for code. Migrations are forward-only: ship additive changes, and restore from PITR for data incidents.
