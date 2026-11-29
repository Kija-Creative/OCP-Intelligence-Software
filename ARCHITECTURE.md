# ARCHITECTURE

OCP Intelligence supplements Arketa; it never replaces it. Arketa remains the system of record for schedule, bookings, attendance, payments and memberships. We mirror what we need (read-only), compute loyalty/retention/occupancy intelligence on top, and communicate through consent-gated channels.

```
          Arketa API / CSV exports / mock fixtures
                         │  (read-only, provider adapters)
                         ▼
   ┌────────────── sync engine (checkpoints, upserts, backoff) ──────────────┐
   │                                                                          │
   ▼                                                                          │
 studio data ──► loyalty engine ──► ledger / rewards ──► redemption desk      │
   │                  ▲                                                      │
   ├──► retention scoring ──► risk snapshots ──┐                             │
   └──► occupancy analytics ──► quiet classes ─┴─► campaign engine ──► notification outbox ──► Resend / Twilio / (mock)
                                                         │                            ▲ consent · suppression · frequency
                                                         ▼                            │ capacity & link re-check at send
                                                   attribution (holdout lift)         │
   Next.js UI (dashboard · member portal · public enrollment) ── server actions ── modules
   scheduler (/api/cron/tick → durable lease-based job queue)  ·  wallet (Apple PassKit service, Google objects)
```

## Layers
* `src/modules/*`: framework-free business logic taking a `Queryable`/`Database`: `loyalty`, `retention`, `occupancy`, `campaigns`, `notifications`, `attribution`, `arketa` (provider layer + sync), `wallet`, `reporting`, `organizations`, plus Phase-E placeholders `referrals`.
* `src/lib/*`: database (drivers, migrations, `withActor`), auth/session/permissions, security (crypto, tokens, rate limit, URL validation), jobs, logging, seed.
* `src/app/*`: routes only: `(auth)` login, `(dashboard)/dashboard/*`, `(member)/member/*`, `(public)/enroll/*` and `/u/*`, `api/*` (cron, health, webhooks, unsubscribe, wallet web service, reports).
* `supabase/migrations` + `supabase/local` (shim used only for non-Supabase targets).

## Key decisions
1. **One SQL dialect, two engines.** `pg` for Supabase/Postgres; embedded PGlite for demo/dev/CI. The same migrations, RLS and constraints run on both; the suite also runs against real Postgres 16 to prove true concurrency (it caught two bugs PGlite hid).
2. **RLS is real, not decorative.** Requests run as role `authenticated`; policies are uncorrelated set-membership subqueries for performance. Trusted background work uses a `SYSTEM` actor and filters `organization_id` explicitly.
3. **Correctness by constraint.** Idempotency keys, unique constraints, append-only triggers and single conditional updates carry the money-like invariants (stamps, rewards, redemptions, sends).
4. **Safe by default.** Demo mode fails closed in production; providers resolve to mocks unless five separate conditions hold; sync is read-only and refuses unverified field mappings; wallet passes are never produced unsigned.
5. **Explain, don't predict.** Risk score is a transparent formula; lift is only claimed against a randomised holdout, with reliability labels.
6. **Durable jobs.** `scheduled_jobs` with idempotency keys, leases (`FOR UPDATE SKIP LOCKED`), backoff+jitter, dead-letter, manual retry. Unimplemented capabilities report `skipped`, never fake success.
7. **Multi-tenant from day one.** Organizations own branding, program, studios, roles, integrations, campaigns and data; OCP is the first tenant (`npm run org:create` onboards the next). No SaaS billing yet: the `organizations.status` and per-org settings are the hooks for it.
8. **Next.js 16 with Cache Components.** Dashboard/member layouts wrap request-time content in `<Suspense>`; the shell prerenders statically and data streams in. `proxy.ts` is only a cheap guard; authorisation is re-checked per page/action.

## Time and money
UTC in storage; organization time zone (`America/Chicago` default) for display and for local-hour logic (class hour/weekday history uses local time, so DST does not shift habits). Money is integer cents; sub-cent message costs round to whole cents per message.
