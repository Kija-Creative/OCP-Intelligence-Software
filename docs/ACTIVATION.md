# Production activation checklist (separate from development)

Do not start until the demonstration has passed acceptance. Each step needs an authorised person; record results beside each item.

**Arketa (read-only)**
- [ ] Authorised OCP administrator generates the API key + partner ID (*Settings → Integrations → Arketa Partner API*).
- [ ] Read the OpenAPI spec; complete the mapping table in `INTEGRATIONS.md §1.2` (every row verified).
- [ ] Limited connectivity test; confirm location names/ids, capacity, attendance fields, membership/purchase availability.
- [ ] Small historical import compared with authorised Arketa reports; discrepancies documented: ______
- [ ] `LIVE_ARKETA_ENABLED=true`, connection `live`; enable scheduled sync.

**Wallet**
- [ ] Apple Developer account, Pass Type ID certificate + WWDR; Google Wallet issuer + service account; approved branding.
- [ ] Issue test passes to staff only; verify a real update arrives after a stamp. `WALLET_LIVE_ENABLED=true`.

**Messaging**
- [ ] Verified email domain (SPF/DKIM/DMARC), approved sender; Twilio messaging service; **A2P 10DLC registration approved**.
- [ ] Consent records confirmed for the cohort (no assumed marketing consent).
- [ ] Webhooks configured with signing secrets; STOP test from a staff phone shows opt-out + suppression.
- [ ] Test sends to explicitly authorised recipients only. `MESSAGING_ENABLED=true`. Keep `promotional_sending_enabled` OFF until the pilot plan authorises it.

**Platform**
- [ ] Supabase production with PITR; MFA on owners/admins; WAF/rate limiting on public routes; `CRON_SECRET`/`APP_ENCRYPTION_KEY` set; Vercel Pro cron active.
- [ ] Privacy policy states retention; export/erasure procedure rehearsed once.
