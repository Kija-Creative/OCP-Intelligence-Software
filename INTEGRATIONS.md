# INTEGRATIONS

Every external system sits behind an adapter. **This document states exactly what has and has not been verified.** Nothing mock is presented as live anywhere in the product (badges: `MOCK`, `DEMO DATA`, `PREVIEW`, `UNVERIFIED`, `ESTIMATE`).

## 1. Arketa (system of record: schedule, bookings, attendance, payments, memberships)

### What could not be done in the build environment
The sandbox's network policy blocked `arketa.com` and `help.arketa.com` (proxy 403 / DNS failure; the `claude mcp add --transport http arketa-help https://help.arketa.com/mcp` command registered but failed to connect). So the following were **not read**: `openapi.json`, `openapi.yaml`, `developers.md`, `llms.txt`, the Sutra API docs, the help-centre pages, and the reporting MCP (which also needs an authorised OCP account holder).
**Owner action:** allow `www.arketa.com` and `help.arketa.com` for the build environment (or supply the OpenAPI JSON), then complete §1.3.

### 1.1 Verified (taken from the product specification, not from Arketa's OpenAPI)
| Item | Value |
|---|---|
| Base URL | `https://us-central1-sutra-prod.cloudfunctions.net/partnerApi/v0` |
| Auth | `Authorization: Bearer <API key>` (key + partner ID from *Settings → Integrations → Arketa Partner API → Generate API Key*) |
| Read example | `GET {base}/{partnerId}/classes?limit=10` |
| Rate limit | documented ceiling 25 requests/second. We throttle to 10/s and honour `Retry-After` |
| Sandbox | none exists → only read-only requests are ever sent. The HTTP client has no write method |

### 1.2 Implemented, but UNVERIFIED against the real API
`ArketaStudioProvider` (`src/modules/arketa/arketa-provider.ts`) hard-codes **only** the route above. Everything else is supplied through configuration after someone reads the spec:

| Normalised field | Arketa source field | Status |
|---|---|---|
| member identifier (`clients.externalId`) | ? | **UNVERIFIED** |
| reservation identifier | ? | **UNVERIFIED** |
| class identifier | ? | **UNVERIFIED** |
| booking status vocabulary (confirmed / canceled / late-canceled / waitlisted) | ? | **UNVERIFIED** |
| attendance / check-in status | ? | **UNVERIFIED** (if absent → use an authorised Arketa attendance report as CSV) |
| class capacity / bookable capacity | ? | **UNVERIFIED** |
| start / end time (format, time zone) | ? | **UNVERIFIED** |
| membership & pricing, class credits remaining | ? | **UNVERIFIED** |
| booking eligibility / cancellation status | ? | **UNVERIFIED** |
| referral information | ? | **UNVERIFIED** |
| reservation `late_canceled` flag and/or cancellation time (needed to detect freed spots) | ? | **UNVERIFIED** (without either, no freed-spot offer can be drafted) |
| cursor pagination parameter names | ? | **UNVERIFIED** (default = single page) |
| per-class vs global reservation listing | ? | **UNVERIFIED** (both supported: `perClass` + `{classId}` route placeholder) |

Behaviour that protects against guessing:
* A required field with no configured source ⇒ `UnverifiedMappingError` listing the missing fields; **no request is made**.
* A resource with no configured endpoint ⇒ `UnsupportedCapabilityError`; surfaced as "unsupported" in the Integrations page.
* Attendance is **never** marked verified by default (`attendanceVerified` must be explicitly mapped or set as an administrator constant).
* `probe()` makes one `classes?limit=1` request and returns **key names only** (no values, so no member data) to help discover the real schema.
* Records that fail normalisation are reported (`rejected`) and written to `failed_events`; they are never dropped silently.

### 1.3 Activation checklist (one-time, needs an authorised OCP administrator)
1. Generate the API key + partner ID; store them as protected server variables (`ARKETA_API_KEY`, `ARKETA_PARTNER_ID`) or in the encrypted `integration_connections.config_encrypted`.
2. Read the OpenAPI spec (or run `probe()`); fill the endpoint, field mapping, pagination and (if needed) per-class settings; mark each verified in this table.
3. Set the `arketa` connection `mode = live` and `LIVE_ARKETA_ENABLED=true`. Run a limited read-only connectivity test; confirm location names/ids, capacity fields, attendance status fields, membership/purchase availability.
4. Import a small historical window and **compare against authorised Arketa reports**; record discrepancies in `docs/ACTIVATION.md`.
5. Only then enable scheduled sync.

### 1.4 Other sources
* **CSV import** (`CsvImportProvider`, formats in `docs/CSV_FORMATS.md`): the documented fallback for anything the API cannot return (e.g. attendance report exports). Same validation and upsert path as the API.
* **Mock** (`MockStudioProvider`): fixtures; always `mode: "mock"`.

### 1.5 Sync behaviour (`src/modules/arketa/sync.ts`)
Order: locations → rooms → clients → classes → reservations → memberships → purchases. Each page commits with its checkpoint (resume after interruption), upserts by `(organization_id, source, external_id)`, a page budget returns *incomplete* and the scheduler continues with a follow-up job, rejected credentials dead-letter after one attempt (no retry storms), 429/5xx back off exponentially with jitter. Suggested cadence (`DEFAULT_SCHEDULE`): classes/reservations/attendance 15 min; members and purchases daily; loyalty/risk evaluation per `BUSINESS_RULES.md`.

## 2. Email: Resend · SMS: Twilio
Adapters in `src/modules/notifications/live-providers.ts`, written from the providers' public documentation and tested with recorded-shape doubles: **not run against the real services** (no accounts here).
* `ResendEmailProvider`: `POST https://api.resend.com/emails`, bearer auth, `Idempotency-Key`, `List-Unsubscribe`.
* `TwilioSmsProvider`: `POST /2010-04-01/Accounts/{sid}/Messages.json`, Basic auth, Messaging Service SID, status callback; error 21610 (recipient opted out) is permanent.
* Webhooks: `/api/webhooks/resend/{org-slug}` (Svix signature, 5-minute replay window), `/api/webhooks/twilio/{org-slug}` (HMAC-SHA1 over the exact public URL + sorted params). Handles delivery status, bounces/complaints (→ suppression), STOP/UNSUBSCRIBE/CANCEL/END/QUIT (→ opt-out + suppression), START (lifts carrier suppression but **does not** re-grant marketing consent), HELP.
* Live sending needs **all** of: `MESSAGING_ENABLED=true`, a `live`+`connected` connection row, credentials in the environment, and for promotions the organization's `promotional_sending_enabled`. `resolveProviders` otherwise returns mocks.
* **Owner actions before live messaging:** verify the sending domain (SPF/DKIM/DMARC), approve the sender identity, complete **US A2P 10DLC brand/campaign registration** for SMS, confirm consent records, and send tests only to explicitly authorised recipients.

## 3. Apple Wallet · Google Wallet
* Apple: `passkit-generator` 3.7.0 (MIT). Signed `.pkpass` with manifest + detached PKCS#7 signature; PassKit web service (register / unregister / list changed / get pass / log) with HMAC-derived per-pass tokens; change-driven APNs push (`Http2ApnsClient`). **Verified:** archive structure, SHA-1 manifest, signature verifiable with OpenSSL, protocol flows, no push when nothing changed. **Not verified:** installation on a real iPhone and live APNs delivery (needs the owner's Apple Developer account: Pass Type ID certificate, WWDR, team id).
* Google: loyalty class/object JSON, signed `savetowallet` JWT (RS256), REST object updates. **Verified:** JWT verifies against the generated key, request shapes. **Not verified:** a real issuer account (issuer id + service account).
* Without credentials **or** with `WALLET_LIVE_ENABLED=false` no pass or link is produced; the member portal shows an explicit `PREVIEW` and the working browser card. Wallet pushes carry no promotional content.

## 4. Reference repositories (evaluated as architectural references only)
The sandbox could reach the npm registry but **not GitHub repository contents**, so these were **not inspected**: `sebastianrdz/Stamply`, `jedo926/PassMate`, `PassKit/passkit-node-quickstart`, `supabase/supabase`, `vercel/next.js` (Next.js docs were read from the installed package's bundled docs instead). No code was copied from any of them.
`alexandercerutti/passkit-generator` was evaluated via the registry and installed: **MIT**, v3.7.0, actively maintained. Finding: it pins `joi@17.13.4`, which has published advisories (prototype pollution via crafted message/rename schemas, ReDoS in `isoDate`/`email({multiple})`); we only validate our own pass fields, and an `overrides` entry pins `joi@17.13.9` (the patched 17.x release); `npm audit` reports 0 vulnerabilities.

Dependency licenses (registry): Next.js, React, Supabase JS/SSR, passkit-generator, pg, PGlite, Recharts, Zod, jose, qrcode, Vitest, Playwright: MIT/Apache-2.0/ISC family; no copyleft runtime dependency was added.

## 5. Supabase
Schema targets Supabase Postgres (RLS, `auth.uid()`, `authenticated` role). Verified on Postgres 16 and PGlite with a compatibility shim that is **never applied to a Supabase project**. Supabase Auth sign-in and cookie refresh (`@supabase/ssr`) are implemented but **not exercised against a live project** (none available): see `DEPLOYMENT.md`.
