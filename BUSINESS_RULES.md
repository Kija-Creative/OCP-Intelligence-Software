# BUSINESS_RULES

All thresholds below are **demonstration defaults**, configurable per organization in `organization_settings` (Settings page). They are not universal rules.

## Loyalty
* **Earning:** one stamp per *verified* check-in at a class that took place, from a *confirmed* reservation, after enrolment. Bookings, canceled/late-canceled/waitlisted reservations, canceled classes, no-shows and unverified check-ins never earn.
* **Enrolment** needs identity verification (email + phone last-4) and creates one unique account (`account_code`). Stamps accrue **from enrolment forward**. Historical credit exists only as an administrator-enabled option with a fixed cutoff date.
* **Idempotency:** the ledger key `(organization_id, source_event_id)` is unique, so a repeated event cannot add a stamp. Corrections are compensating ledger entries (append-only table; a given entry can be reversed once). Reversals void still-available rewards that are no longer earned; redeemed rewards are never clawed back.
* **Cycles:** card length (default 10). The next card starts the moment one is full; issued-but-unredeemed rewards are preserved. Defaults: grip socks at 5, guest pass at 10 (staff-fulfilled), repeating each card.
* **Rewards:** issued transactionally, unique per `(account, rule, cycle)`. Redemption is one conditional `UPDATE … WHERE status='available'`, so two staff devices cannot both redeem; a `UNIQUE(issued_reward_id)` on redemptions is the backstop. Class/package rewards create a **staff fulfillment task** and the UI states they have *not* been delivered automatically.
* **Bonus (double-stamp) promotions:** require a promotion id, window, class selector, multiplier, caps and published terms. By default only reservations made **after** the promotion starts qualify (`any_booking` is an opt-in). The terms in force are snapshotted at booking. Bonus is paid **only after verified attendance**. Overlapping promotions never stack: the single best applies, clamped to the program ceiling (default 2×), and per-member/total caps are never exceeded. Stopping a campaign prevents new invitations; existing enrolments are still honoured.
* **Campaign-recipient restriction:** a quiet-class or campaign bonus is created as a promotion with `member_eligibility = {"campaign_recipients": true}`. A reservation joins it only if the member has a live (queued / sent / converted) recipient row for that campaign, so a member who was never invited, or who was excluded by consent or frequency rules, cannot earn the bonus by happening to book the class. `member_eligibility` supports only this one rule today. A bonus campaign may still be sent to members who are not enrolled in loyalty; they earn nothing until they enroll.

## Retention score (explainable heuristic, **not a validated churn predictor**)
`score = 100·Σ weightᵢ·subscoreᵢ − upcomingBookingCredit`, clamped 0-100.
| Factor | Sub-score (0-1) | Default weight |
|---|---|---|
| Recency | `(daysSinceLast / ownTypicalGap − 1)/(4 − 1)`, clamped | 0.45 |
| Cadence decline | `((baselineRate − recentRate)/baselineRate)/0.6`, clamped | 0.30 |
| Absolute inactivity | `daysSinceLast / 30`, clamped | 0.15 |
| Cancellations | `cancels28d / (cancels28d + attended28d)` | 0.10 |
Own typical gap = median interval over the last 56 days (fallback `7/weeklyRate`). Recent = last 28 days; baseline = the 28 days before. Upcoming booking: −25 points.
Classes: `healthy` < 25 ≤ `declining` < 60 ≤ `at_risk`; `inactive` when ≥ 30 days since last class; `insufficient_history` for never-attended, newly enrolled (<28 days) or < 3 classes in 56 days. A member who normally attends 3×/week is flagged after a much shorter absence than a 1×/week member (verified by synthetic cases in `tests/unit/retention.test.ts`).
**Validation status:** checked against hand-built synthetic cases only. It must be back-tested against real retention outcomes (pilot weeks 1-4) before anyone describes it as predictive.

## Occupancy
* **Reserved occupancy** = confirmed reservations ÷ *bookable* capacity. **Attended occupancy** = verified check-ins ÷ bookable capacity (held classes only). Both are **pooled** (Σ numerators ÷ Σ denominators) and **exclude canceled classes**.
* **Quiet class:** < 60 % reserved, evaluated 24 h and 6 h before start, ≥ 2 open spots; target 80 %; invitation budget = `(ceil(target·capacity) − reserved) × 4` capped at 25; minimum notice 3 h. Auto-drafted campaigns need **manual approval**. In the class list, the **Quiet** badge appears only for a class inside the evaluation lead window (`max(evaluateHoursBefore)`), so a class three days away is not called "quiet" merely because it is not yet full.
* **Scheduler:** recurring jobs are enqueued once per time bucket (idempotent). The operator action **Run scheduler now** (Settings / Demo tools) forces a fresh run of every recurring job even within the same bucket; it never touches another organization's work.

## Campaign safety (enforced at send time, not just at build time)
Eligibility is explained per member: admin exclusion, unverified or frozen membership, no remaining credits (when known), already booked, no explicit **promotional** consent (a booking email/phone is *not* consent), suppressed address, contact frequency (≤1 / 24 h, ≤3 / 7 d, 24 h cooldown), already claimed by an equal-or-higher-priority live campaign. Immediately before each send the engine re-checks consent, suppression, frequency, class status/capacity/notice/target, booking-link validity, quiet hours (deferred, not dropped) and budget. Links must be https on an allow-listed host, class URL → studio schedule URL → org schedule URL; **never an invented deep link**. Sending is at-most-once (claim by conditional update; an interrupted send is failed for review, never re-sent). Randomised **holdouts** (default 10 %) are assigned reproducibly.

## Automatic win-back (scheduler job `evaluate_win_back`, daily)
Drafts at most **one** win-back campaign per studio-local day for members whose last attended class was 7 to 14 days ago, each paired with an open class that matches their studio, weekday, hour and instructor (a member with no suitable class is excluded with the reason `no_suitable_class`, never given an invented one). The draft is `pending_approval` and **nothing is queued or sent until a person approves it**; all send-time checks above still apply. An unapproved draft is canceled (superseded) when the next day's is created, and a run that finds nobody eligible leaves no campaign behind. Idempotent per local day. The playbook that ties this to loyalty and quiet-class bonuses is `docs/RETENTION_PLAYBOOK.md`.

## Attribution and revenue
* `direct` = booked the exact promoted class after the message; `estimated` = other bookings/purchases by a recipient within the 7-day window; `unattributed` = the same events for holdout members (comparison only).
* Lift = treated conversion rate − holdout rate with a 95 % interval; reliability flags: `no_holdout`, `insufficient_sample` (< 30 per arm), `not_significant`, `significant`. Without a significant randomised result the UI says it is **not** proven incremental revenue. Arketa does not return click data, so "direct" is a strong temporal link, not proof.
* Rewards are reported at **fulfillment cost** and **retail value** separately. Monthly campaign budget = actual delivery cost + committed reward estimate; exceeding it blocks new automated campaigns unless an administrator records an exception.
