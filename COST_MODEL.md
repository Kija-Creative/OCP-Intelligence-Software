# COST_MODEL

**Prices are approximate list prices from memory and were NOT re-verified (the sandbox cannot browse vendor pricing). Confirm every figure at purchase time.** The model is a formula so it can be updated in minutes; nothing is purchased by this project.

## Fixed monthly infrastructure (single tenant, pilot → 3 studios)
| Item | Assumption | Approx. USD/month |
|---|---|---|
| Vercel Pro (needed for 5-minute cron, commercial use) | 1 seat | ~20 |
| Supabase Pro (PITR backups, no pausing) | 1 project, small compute | ~25 |
| Resend (transactional + promotional email) | free tier covers pilot; paid tier if > ~3k emails/month | 0 – ~20 |
| Twilio number / messaging service + A2P 10DLC | 1 number + brand/campaign registration (one-time fees + small monthly) | ~5 – ~15 |
| Domain/DNS, email-auth records | existing | ~0 |
| Apple Developer Program (Wallet certificates) | annual fee ÷ 12 | ~8 |
| Google Wallet issuer | no fee | 0 |
| **Platform subtotal (fixed)** | | **~60 – ~100** |

## Variable cost per message
`monthlyVariable = emails × emailUnit + smsSegments × (smsUnit + carrierFee)`
* Email: sub-cent per message (configured as `emailUnitCostCents`, rounded to whole cents).
* SMS: per-segment price + carrier surcharges, roughly 1 cent per segment all-in in the US: configured as `smsUnitCostCents` (default 1¢). Messages over 160 GSM characters use multiple segments.
Example: 3 studios, 400 quiet-class/win-back SMS + 1,500 emails per month ≈ 4 USD SMS + ~0 – 2 USD email.

## Reward cost (a business cost, not infrastructure)
Reported at **fulfillment cost**, separately from retail value, from `reward_rules.fulfillment_cost_cents`. Demo assumptions (grip socks 6.50 USD cost / 18.00 USD retail; guest pass 15.00 USD opportunity cost) are placeholders: replace with real figures in Settings. Budget guard: monthly campaign budget blocks new automated promotions once `delivery cost + committed reward estimate` exceeds it.

## Total
Roughly **60 – 100 USD/month fixed + ~5 – 25 USD/month variable messaging** for the OCP pilot, excluding reward fulfillment and development time. At multi-tenant scale the fixed share amortises across organizations.
