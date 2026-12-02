# Studio staff operating guide

## Front desk: redeeming a reward (Rewards page)
1. Ask the member to open their card (`/member`) → **Show at the desk** on the reward. They see a QR code and an 8-character code.
2. On **Rewards**, scan the QR (a scanner that types text works) or type the code, then **Look up**. Check the member's first name and the reward.
3. Choose your studio and press **Redeem**. Each outcome is explained: *already redeemed*, *expired*, *wrong studio*, *code expired (ask them to refresh)*.
4. **Guest passes and class credits are not delivered automatically.** A **fulfillment task** appears: grant it in Arketa, then press **Mark done**. Never tell a member it is applied until you have done so.
5. Redemptions cannot be undone by front desk. If a mistake happens, tell a manager (a compensating correction is recorded, history is never edited).

## Managers (assigned studios)
* **Classes**: upcoming fill, quiet classes, class-level history. **Members**: search, risk explanation, consent (read-only), exclude someone from automated messages (reason required).
* **Stamp corrections**: member page → adjust or reverse an entry (reason required; history is kept).
* **Campaigns**: you can draft and preview; **approval needs an owner/administrator**.

## Owners and administrators
* **Campaigns**: *Build recipients* shows who will be messaged, who is excluded and why, the holdout group, and **estimated** costs. *Approve* → *Queue & start*. Sends currently go to **mock** providers until live messaging is activated (see `docs/ACTIVATION.md`). Cancelling stops new messages; stamps already promised are still honoured.
* **Settings**: thresholds, quiet hours, frequency caps, costs, monthly budget (and approved exceptions), promotional-sending switch (owner only).
* **Campaigns**: each morning the system may add an **Auto-drafted** win-back campaign (members who have not been in for 7 to 14 days, each matched to a class that suits their usual schedule) and quiet-class campaigns for under-booked classes. Nothing is sent until an owner or administrator approves it; read the recipient list first, every row says why a member is in or out. The full approach is in `docs/RETENTION_PLAYBOOK.md`.
* **Freed spots**: when someone cancels late or calls in, the system drafts a **Spot opened** offer (double stamps by default) for members who would plausibly come: their usual day and hour, or their favorite instructor teaching, not just anyone nearby. It asks a few at a time; if the spot is still open 20 minutes later it asks the next few, until it is too late to book. The campaign page shows who was asked in which wave and why. Classes with a waitlist are skipped, and the person who canceled is never invited. Approve it under Campaigns, or an administrator can switch on automatic sending in Settings → Occupancy. Late-cancel fees and credits are still handled in Arketa; this does not change them.
* **Classes**: the *Week at a glance* grid shows every start time by day for each studio; amber cells are quiet classes. Select a cell to open the class.
* **Automations**: job health, dead-letter retry, run now. A job marked **SKIPPED** did not run for the stated reason. *Run now* forces a fresh run of every recurring job even if one already ran in the current 15-minute window.
* **Demo tools** (demonstration organizations only, administrators): simulate a member enrolling, attending, booking or a class being held, so the whole workflow can be shown without a studio-system connection. Everything it creates is marked `demo` and the page refuses to work on a real organization.
* **Reports**: CSV exports (audited) and printable weekly/monthly views.

## What the numbers mean
*Reserved occupancy* = confirmed ÷ bookable spots. *Attended occupancy* = verified check-ins ÷ bookable spots. **ESTIMATE** badges are calculations, not recorded facts. *Direct campaign bookings* are not proof a message caused a booking; only a campaign's holdout comparison estimates lift.
