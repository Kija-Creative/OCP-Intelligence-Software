# Retention playbook

The retention strategy this product is built around, in plain terms. It is the three-play approach shown in a "if I opened a Pilates studio" Instagram reel the owner shared: **never discount, reward consistency instead.** This page maps each play to what the app actually does today, what a person still has to do, how it is measured, and what is not built.

> The reel's closing figure ("100 classes per regular per year") is marketing, not evidence. Nothing in this app promises it. Results here are measured against randomised holdouts and labelled observational unless a holdout comparison is statistically significant.

## The principle
No giveaways, no percentage-off codes. Members earn **stamps for verified attendance**, and the studio spends nothing extra to fill a seat except the stamps a member earns by turning up. Every message needs the member's promotional opt-in, and every send is re-checked at send time (consent, do-not-contact list, frequency caps, quiet hours, class capacity and notice, verified booking link, budget).

## Play 1: two rewards on one card
**What the reel does:** a 10-class card with a reward at class 5 (free grip socks) and another at class 10 (a free private session). The mid-card reward matters because one reward at the end is "too long to wait".

| | |
|---|---|
| In the app | Loyalty program with a stamp card (default 10) and reward rules per milestone. Defaults: grip socks at 5, a complimentary guest pass at 10, repeating each card. The member card shows the next reward and rewards ready to use |
| Change it | Loyalty → Program settings → reward rules. To match the reel exactly, make the class-10 reward a private session and set its fulfillment cost so budget figures stay honest |
| Person still needed | Front desk grants class and package rewards in Arketa and marks the task done. These are never delivered automatically and the screen says so |
| Measured | Rewards funnel (issued, redeemed, expired) on the Loyalty page; reward cost reported at fulfillment cost and retail value separately |
| Not built | Wallet pass artwork (needs Apple/Google credentials); the card is a web page today |

## Play 2: automatic win-back at about 10 days
**What the reel does:** a member who has not been in for 10 days gets a personal nudge, "We saved your reformer. Thursday at 7?", with a one-tap booking button for the slot they usually take.

| | |
|---|---|
| In the app | A **daily scheduler job** (`evaluate_win_back`) finds members whose last attended class was 7 to 14 days ago, pairs each with an open class that matches their own studio, weekday, hour and instructor (never an invented class), and drafts **one win-back campaign** for approval. The automatic draft uses a fixed 7 to 14 day window. The manual win-back form (Campaigns → New) also offers 14 to 30 days, 30+ days, "attending less than their own usual pattern" and "recently canceled", and the Retention page scores each member against their own rhythm |
| Always checked | Opt-in for the channel, not already booked, membership active, frequency caps (one promotional message a day, three a week), quiet hours (held, not dropped), a verified https booking link on an allowed host, holdout group (10%) kept back for measurement |
| Person still needed | **An owner or administrator approves each day's draft** (one click on the Campaigns page, it is marked "Auto-drafted"). Unapproved drafts are superseded by the next day's so a stale list is never sent. Live sending also needs the studio's promotional-sending switch (off by default) and live provider credentials; until then sends go to a clearly labelled mock |
| Measured | Holdout comparison of rebooking within 7 days, shown with a confidence interval and a reliability label. A direct booking of the suggested class is a strong timing signal, not proof |
| Not built | Auto-approval. It is deliberately left as a decision for the owner; the safety rules above would still apply. The wording is the standard win-back template (editable under Templates), which is warmer than but not identical to the reel's one-liner |

## Play 3: quiet-class push with double stamps
**What the reel does:** the owner sees a class half empty (Wednesday 1 PM) and sends the regulars "Wednesday 1 PM: double stamps." One class counts as two stamps, so no discount is given.

| | |
|---|---|
| In the app | Classes page has a **Week at a glance** grid per studio (start times by day, dots for spots, amber for quiet). A scheduler job (`evaluate_quiet_classes`, hourly) drafts a quiet-class campaign for each class under the threshold inside its evaluation window (24 h and 6 h before start by default), for approval. Recipients are ranked by how well the class fits their habits, capped per class, and the bonus applies **only to members who received the invitation** and only after verified attendance |
| Person still needed | Approve the draft. Stop it any time; existing enrolments are still honoured |
| Measured | Bonus stamps issued, bookings made by invited members, holdout lift; attendance still counts only from verified check-ins |
| Tunable | Quiet threshold (60% reserved), open spots (2), notice (3 h), bonus multiplier (2x, never above the program ceiling) in Settings → Occupancy |

## Play 4: a canceled spot is an offer, not a penalty
**The idea (from the owners):** when someone calls in to cancel, or cancels late online, do not punish them. Cancel it, and tell members who might want the spot: "A spot just opened. Fill it and earn double stamps."

| | |
|---|---|
| In the app | A 5-minute job (`evaluate_freed_spots`) finds classes with a short-notice cancellation that still have a free spot and drafts one **Freed spot** campaign per class. The message says a spot opened (it never says who canceled). The bonus is 2x stamps, only for invitees, only for that class, only after verified attendance |
| Who is asked | **Only members who would plausibly come**, judged from their own history: it is their usual day and hour, **or** their favorite instructor is teaching (even at another time or studio), **or** it is their usual hour at their usual studio, and they have attended in the last 28 days. Nobody is invited just for living near the studio. Members already booked into an overlapping class are skipped |
| Waves | The best-fitting few (3 by default) are asked first. If the spot is still open 20 minutes later (a decline is detected by "did not book"), the next-best few are asked, and so on, until it is too late to book (2 hours before the start by default; the gap shrinks when time is short). The moment someone takes the spot, the remaining waves are cancelled |
| Safety | The person who canceled is never invited. Classes with a waitlist are skipped (the waitlist gets the spot first). Same consent, frequency, quiet-hours and link checks as every campaign, repeated at the moment each wave is sent |
| Person still needed | Approve each offer, **or** an administrator switches on automatic sending (Settings → Occupancy, off by default), which is the realistic setting for a same-day spot. The front desk still enters call-in cancellations in Arketa as usual |
| What the app cannot do | It cannot waive a late-cancel fee or restore a credit: it never writes to Arketa. Set that policy in Arketa (for example, stop charging late cancels) |
| Measured | Direct bookings of the freed class by invitees on the campaign page, shown as direct bookings, not proven revenue |
| Try it | Demo tools → "A member cancels late or calls in", then Campaigns |

## How the four plays fit together
1. The card makes showing up the thing that earns something.
2. Win-back catches members who slip, early and personally.
3. Quiet-class bonuses fill empty seats using the same currency (stamps), so there is no discount to train members to wait for.
4. A late cancellation turns into a fill-the-spot offer in the same currency, so the studio stops chasing penalties and members see a reason to say so early.

## What a studio should do in week one
1. Check the program rewards match what the studio is willing to fulfil (Play 1).
2. Approve the first day's win-back draft and read the recipient list: each row says why a member is in or out.
3. Approve one quiet-class campaign. Leave holdout at 10% so results can be believed.
4. After four weeks, read the holdout comparison before changing anything.

## Honest limits
* Demonstration data only. No real member has been messaged and no live Arketa connection exists, so attendance feeds, "last attended" dates and class availability are synthetic until the Arketa mapping is verified (`INTEGRATIONS.md`).
* The risk score is an explainable heuristic checked on synthetic cases, not a validated predictor. Back-test it on the first weeks of real data.
* Win-back lift on a studio of OCP's size may stay "insufficient sample" for weeks; the page will say so instead of claiming a result.
