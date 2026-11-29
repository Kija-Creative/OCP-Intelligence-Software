# SECURITY

## Implemented controls (and where they are tested)
| Area | Control | Evidence |
|---|---|---|
| Tenant isolation | `organization_id` everywhere + RLS on every tenant table; app queries run as role `authenticated` with the actor in transaction-local settings | `tests/integration/security.test.ts` (35 cases: cross-tenant read/insert/update/delete, org-move, dual-role users, deactivation, orphan users, anon role, context leakage) |
| Authorization | Server-side `assertStaff`/`staffContext(permission)` on every page and action; DB policies as the independent second layer; hidden UI is never authorization | permission matrix test + security suite |
| Least privilege | Front desk cannot read campaigns/consent/risk/purchases; analysts are read-only; managers limited to assigned studios; members only their own rows | security suite |
| Credentials at rest | Integration config AES-256-GCM, key derived per purpose from `APP_ENCRYPTION_KEY`; `config_encrypted` column-revoked from all end-user roles | security + sync-jobs tests |
| Secrets in logs | Logger redacts credential/contact keys, bearer tokens and long opaque strings (UUIDs kept for correlation); HTTP client never puts the Authorization header in errors | `tests/unit/logging.test.ts`, `arketa-provider.test.ts` |
| Tokens | Member links, reward QR tokens, unsubscribe links: HMAC-signed, purpose-bound, expiring; redemption QR TTL 15 min; constant-time compare | loyalty + portal tests |
| Redemption safety | Atomic conditional update + unique constraint; simultaneous scans cannot double-redeem | loyalty tests on PGlite **and real Postgres** |
| Scheduler | `/api/cron/tick` requires `Authorization: Bearer $CRON_SECRET`, fails closed (503) when unset | route behaviour verified on the production build |
| Webhooks | Resend (Svix) + Twilio signature verification before parsing, replay window, size cap, rate limit | `live-providers.test.ts` |
| Messaging | Separate promotional/transactional consent, hashed suppression list, STOP handling, quiet hours, frequency caps, one-click unsubscribe via POST only | campaigns, inbound tests |
| Input validation | Zod on env, forms/actions, provider payloads; parameterised SQL everywhere (`bulkInsert` allow-lists identifiers) | all suites |
| Redirects/URLs | Booking links must be https on an allow-listed host; redirect paths same-site only | `src/lib/security/urls.ts`, campaign tests |
| Enumeration | Public enrollment returns an identical response for match / no match / wrong phone; rate limited per IP and email | portal tests |
| Sessions | httpOnly, SameSite=Lax, Secure outside development; role/studio/active flag re-read from the DB each request; Supabase mode verifies the JWT with `getUser()` | session code |
| CSRF | Next.js server actions enforce same-origin; cookies SameSite=Lax; state changes never on GET | framework + design |
| Fail-closed demo | Demo sign-in/data exist only outside production or with explicit `DEMO_MODE=true`; production with no auth provider shows "Sign-in is not configured" | verified by running the production build with and without flags |
| Headers | `nosniff`, frame deny, referrer policy, permissions policy, COOP; private areas `noindex` + `Cache-Control: private, no-store` | `next.config.ts`, `proxy.ts` |
| Exports | `reports.export` permission, formula-injection-safe CSV, minimal personal data, **capped at 50,000 rows**, audit record per export | exports tests |
| Front-desk redemption | A redemption is recorded against a studio, which must be one of the staff member's own assigned studios (a desk cannot redeem "as" another studio) | rewards/portal tests |
| Keyboard access | Horizontally scrolling tables become keyboard-focusable only while they overflow (`ScrollRegion`); axe-core WCAG 2.1 A/AA clean on every route | `tests/e2e/a11y.spec.ts` |
| Audit | append-only `audit_logs` (identifiers/counts only) | security suite |
| Dependencies | `npm audit` = 0 vulnerabilities (`joi` pinned via `overrides`); CI fails on high severity | CI |

## Known gaps / follow-ups (be honest)
* **Rate limiting is per-instance memory.** Put public endpoints behind Vercel WAF/rate limiting or a shared store (Upstash/Vercel KV) before launch.
* **No strict CSP yet** (nonce-based CSP with Next.js needs a proxy-generated nonce); baseline headers only.
* **MFA** for staff is a Supabase Auth setting: enable it for owners/admins before go-live.
* **Per-organization encrypted provider credentials** are supported for Arketa only; Resend/Twilio use environment credentials (single tenant). Multi-tenant live messaging needs per-org config.
* **Secure-link model:** member links are reusable bearer secrets for 7 days and exchange to a 30-day session. Single-use links are a possible hardening step.
* **Studio managers can see all members organisation-wide**, not only members of their assigned studios (their *operational* data is studio-scoped). Tighten before onboarding a multi-owner franchise.
* Live paths (Supabase Auth JWT verification, Resend/Twilio webhooks, Apple/Google Wallet) have been exercised only against doubles and locally generated keys, never the real services.
* Penetration test and a third-party review have not been performed. Automated accessibility checks do not replace a manual screen-reader pass.

## Personal data
Data minimisation: message bodies are never stored (template id + version + rule version only); webhook/log payloads exclude contact details; suppression uses hashes. Export and erasure: `src/modules/organizations/privacy.ts`. Retention periods are an owner decision: document them in the studio's privacy policy.
