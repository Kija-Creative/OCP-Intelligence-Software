# Beta runbook: a real, working version for a chosen group of members

This turns the demo into a working system for **a small, chosen group of real members**. Read "What the beta is" first, because it is deliberately narrower than the full product.

## What the beta is (and is not)
| | Beta |
|---|---|
| Database and sign-in | **Real**: a Supabase project (Postgres + staff login). No demo data, no demo accounts. |
| Members | **Only the people you list** in `clients.csv`. Anyone not listed cannot enroll (the enrollment page gives the same generic answer either way). |
| Studio data | **Imported from Arketa exports (CSV)** on a schedule you control (daily or weekly). Arketa stays the system of record and is never written to. The live Arketa connection is not used until its field mappings are verified. |
| Stamps | Earned only from **verified check-ins** in the imported attendance. |
| Email | **Live transactional email** (secure card links) through Resend, once you add the Resend key. |
| Promotional messages (win-back, quiet class, freed spot) | **Approval-only** and sent only to members who opted in. Off until an administrator switches promotional sending on in Settings. Start with email only. |
| Text messages (SMS) | **Not in the first beta.** US texting needs carrier registration that takes days to weeks. |
| Wallet passes | Off (needs Apple and Google accounts). The web card works on any phone. |

## What you need to bring
1. **A Supabase project** (free tier is fine to start). Note: project URL, anon key, service-role key, and the **Session pooler** connection string (Settings → Database → Connection string). The service-role key and connection string are secrets: never paste them in chat or commit them.
2. **A Resend account** with a verified sending domain (needs access to that domain's DNS), plus an API key.
3. **Your Arketa exports** for the beta members only (clients, classes, reservations with check-ins). Column layout: `docs/CSV_FORMATS.md`.
4. **The beta list and their consent.** Tell each member what the program is, what data is used, and that they can leave. Record it. Do not import anyone who has not agreed.
5. Your answers to: which studios, how many members, which weeks.

## Setup (once)
Run these in PowerShell inside your `pimp` folder (`cd "$HOME\pimp"`), one box at a time. Do **not** share the enrollment link with anyone until step 12 is done.

1. Get the latest code and install: `git pull` then `npm ci`.
2. Supabase → Authentication → Users → **Add user** (email + password) for each staff member. Copy the owner's **User UID**.
3. Hidden entry of the database address (this window only): `. .\scripts\use-database.ps1`
4. Create the tables: `npm run db:migrate`
5. Create the organization and owner:
   `npm run org:create -- --slug oak-cliff-pilates --name "Oak Cliff Pilates" --owner-user-id <UID> --owner-email <email> --owner-name "<name>"`
6. Load the cohort (this also creates the studios): `npm run import:csv -- --org oak-cliff-pilates --dir "C:\path\to\export" --checked-in-means-verified`
7. Take the loyalty program live with your real rewards and terms (a draft cannot be edited or joined):
   `npm run program:activate -- --org oak-cliff-pilates --terms "Earn one stamp for every class you attend. Stamps come only from verified check-ins. ..." --reward5 "Free grip socks" --cost5 650 --reward10 "Free private session" --cost10 6000 --staff10`
8. Add other staff (repeat per person): `npm run staff:add -- --org oak-cliff-pilates --user-id <UID> --email <email> --name "<name>" --role front_desk --studios "<studio name>"`
   Roles: `org_admin`, `studio_manager`, `front_desk`, `analyst`. Studio-scoped roles need `--studios` (a studio name or slug; comma-separated for several).
9. Point Vercel at the real system. **Remove** `DEMO_MODE` and `ALLOW_DEMO_RESET`, then add: `NEXT_PUBLIC_SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_ANON_KEY`, `SUPABASE_SERVICE_ROLE_KEY` (sensitive), `DATABASE_URL` (sensitive), `NEXT_PUBLIC_APP_URL` (your https address), and for email `MESSAGING_ENABLED=true`, `RESEND_API_KEY` (sensitive), `EMAIL_FROM_ADDRESS`. Keep `APP_ENCRYPTION_KEY` and `CRON_SECRET`.
   Example, re-using the value you entered in step 3 without retyping it:
   `vercel env add DATABASE_URL --environment "production,preview" --value $env:DATABASE_URL --sensitive --yes`
   Remove the old ones: `vercel env rm DEMO_MODE production --yes` (and the same for `ALLOW_DEMO_RESET`, and for `preview`).
10. Switch email to live for this organization: `npm run messaging:set -- --org oak-cliff-pilates --provider resend --mode live`
11. `vercel deploy --prod --yes`
12. Sign in at `/login` with a Supabase staff account. In **Settings**, fill in the registered business address, support email and the real schedule and terms links. Check **Loyalty → Program settings**. Then, and only then, share the enrollment link.

## Weekly routine
1. In Arketa, export for the beta members: clients, classes, reservations (with check-in status). Save as `clients.csv`, `classes.csv`, `reservations.csv` (and `memberships.csv` if you have it) in one folder.
2. `npm run import:csv -- --org oak-cliff-pilates --dir "C:\path\to\export" --checked-in-means-verified`
   It prints what was read, saved and rejected, with reasons. It is safe to repeat. Reservations for people not in `clients.csv` are rejected on purpose.
3. Stamps appear after the import. Members redeem at the **Rewards desk**.
4. Review drafts under **Campaigns** (win-back, quiet class, freed spot). Approve only what you want sent.

## Inviting members
Each member enrolls at `https://<your address>/enroll/oak-cliff-pilates` with their email and the last four digits of their phone **as on file in Arketa**. They get a secure link by email (valid 15 minutes) and a 30-day session on their phone.

## Measuring it (read `docs/RETENTION_EVIDENCE.md` first)
A small beta **cannot prove a retention lift** (it would take thousands of members). It can prove that it works, that members use it, and that it does no harm. Track: enrollment rate, stamps earned, rewards redeemed, message opt-in and opt-out rates, replies and bookings from offers, and how many freed spots were refilled. For anything causal, keep a randomised holdout.

## Stopping and privacy
- **Stop all outgoing mail now:** set `MESSAGING_ENABLED=false` in Vercel and redeploy, or `npm run messaging:set -- --org oak-cliff-pilates --provider resend --mode mock`.
- Promotional sending has its own switch in Settings (off by default).
- A member can be exported or erased (`src/modules/organizations/privacy.ts`); ask and I will run it.

## Known gaps before you rely on it
- **Supabase sign-in has never been run against a live Supabase project.** Expect to fix a first-run problem or two; paste any error text (no secrets).
- **The Arketa live connection is unverified**, so data arrives by CSV. A staff upload screen does not exist yet (the import runs from PowerShell).
- Text messages, wallet passes and per-organization provider keys are not part of this beta.
