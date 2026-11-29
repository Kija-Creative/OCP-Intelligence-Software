import type { Database, Queryable } from "@/lib/database/types";
import { addDays } from "@/lib/time";
import { liftStats, meanLift, RELIABILITY_NOTE, type LiftResult } from "./stats";

/**
 * Campaign attribution. Three honest categories:
 *   direct        the member booked the exact class we promoted, after receiving the message
 *   estimated     other bookings/purchases by a recipient inside the attribution window
 *   unattributed  the same events for HOLDOUT members (kept for comparison, never claimed)
 * Nothing here observes clicks: Arketa does not return UTM data, so "direct" is a strong
 * temporal link, not proof of causation. Only the randomised holdout comparison estimates lift.
 */

export const DEFAULT_WINDOW_DAYS = 7;

const PURCHASE_REVENUE_TYPE: Record<string, string> = {
  drop_in: "paid_drop_in", class_pack: "class_pack_purchase", intro_offer: "class_pack_purchase", membership: "membership_purchase",
};

export interface ReconcileResult { campaigns: number; events: number }

export async function reconcileCampaignAttribution(
  db: Database, input: { organizationId: string; now?: Date; windowDays?: number },
): Promise<ReconcileResult> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const window = input.windowDays ?? DEFAULT_WINDOW_DAYS;
  const campaigns = await db.query<{ id: string }>(
    "select id from campaigns where organization_id = $1 and status in ('running', 'completed', 'canceled', 'paused')", [org]);
  let events = 0;

  for (const c of campaigns.rows) {
    // Recipients with an exposure time: treatment = sent notification time; holdout = campaign's first send time.
    const recips = await db.query<{
      id: string; member_id: string; target_class_id: string | null; arm: string; exposed_at: Date | null;
    }>(
      `select cr.id, cr.member_id, cr.target_class_id, ea.arm,
              coalesce(n.sent_at, (select min(sent_at) from notifications where campaign_id = cr.campaign_id and sent_at is not null)) as exposed_at
         from campaign_recipients cr
         join experiment_assignments ea on ea.campaign_id = cr.campaign_id and ea.member_id = cr.member_id
         left join notifications n on n.id = cr.notification_id
        where cr.campaign_id = $1 and cr.organization_id = $2 and cr.status in ('sent', 'converted', 'holdout')`, [c.id, org]);

    await db.transaction(async (tx) => {
      for (const r of recips.rows) {
        if (!r.exposed_at) continue;
        const treated = r.arm === "treatment";
        const until = addDays(r.exposed_at, window);
        if (treated) events += await record(tx, org, c.id, r.id, r.member_id, "exposure", `exposure:${r.id}`, r.exposed_at, "direct", null);

        const bookings = await tx.query<{ id: string; class_id: string; booked_at: Date }>(
          `select id, class_id, booked_at from reservations where organization_id = $1 and member_id = $2 and status = 'confirmed'
             and booked_at >= $3 and booked_at < $4`, [org, r.member_id, r.exposed_at.toISOString(), until.toISOString()]);
        for (const b of bookings.rows) {
          const direct = r.target_class_id !== null && b.class_id === r.target_class_id;
          const attr = !treated ? "unattributed" : direct ? "direct" : "estimated";
          events += await record(tx, org, c.id, r.id, r.member_id, "booking", b.id, b.booked_at, attr, null);
          const att = await tx.query<{ id: string; occurred_at: Date }>(
            "select id, occurred_at from attendance_events where reservation_id = $1 and status = 'checked_in' and verified", [b.id]);
          for (const a of att.rows) events += await record(tx, org, c.id, r.id, r.member_id, "attendance", a.id, a.occurred_at, attr, null);
          if (treated && direct) await tx.query("update campaign_recipients set status = 'converted' where id = $1 and status = 'sent'", [r.id]);
        }

        const purchases = await tx.query<{ id: string; kind: string; amount_cents: number; refunded_cents: number; purchased_at: Date }>(
          `select id, kind, amount_cents, refunded_cents, purchased_at from purchase_records where organization_id = $1 and member_id = $2
             and kind in ('drop_in', 'class_pack', 'intro_offer', 'membership') and purchased_at >= $3 and purchased_at < $4`,
          [org, r.member_id, r.exposed_at.toISOString(), until.toISOString()]);
        for (const p of purchases.rows) {
          const attr = treated ? "estimated" : "unattributed";
          const rev = await tx.query<{ id: string }>(
            `insert into revenue_events (organization_id, member_id, campaign_id, event_type, amount_cents, occurred_at, attribution, source_ref)
             values ($1,$2,$3,$4,$5,$6,$7,$8)
             on conflict (organization_id, event_type, source_ref) do update set campaign_id = excluded.campaign_id
             returning id`,
            [org, r.member_id, c.id, PURCHASE_REVENUE_TYPE[p.kind], p.amount_cents - p.refunded_cents, p.purchased_at.toISOString(), attr, `purchase:${p.id}:${c.id}`]);
          events += await record(tx, org, c.id, r.id, r.member_id, "purchase", p.id, p.purchased_at, attr, rev.rows[0]?.id ?? null);
        }
      }
    });
  }
  return { campaigns: campaigns.rows.length, events };
}

async function record(
  tx: Queryable, org: string, campaignId: string, recipientId: string, memberId: string,
  type: "exposure" | "booking" | "attendance" | "purchase", ref: string, at: Date, attribution: string, revenueEventId: string | null,
): Promise<number> {
  const r = await tx.query(
    `insert into campaign_attribution (organization_id, campaign_id, recipient_id, member_id, event_type, event_ref, occurred_at, attribution, revenue_event_id)
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9) on conflict (campaign_id, member_id, event_type, event_ref) do nothing`,
    [org, campaignId, recipientId, memberId, type, ref, at.toISOString(), attribution, revenueEventId]);
  return r.rowCount;
}

export interface CampaignResults {
  campaignId: string;
  objective: string;
  sent: number;
  suppressed: number;
  failed: number;
  treatment: number;
  holdout: number;
  /** Strict: booked the exact promoted class after the message. */
  directBookings: number;
  estimatedBookings: number;
  attendances: number;
  conversionDefinition: string;
  bookingLift: LiftResult;
  bookingLiftNote: string;
  grossRevenueCents: { direct: number; estimated: number };
  incrementalRevenueCents: { estimate: number; ciLow: number; ciHigh: number } | null;
  costs: { communicationCents: number; rewardFulfillmentCents: number; estimatedRewardCents: number };
  costPerIncrementalBookingCents: number | null;
  incrementalContributionCents: number | null;
  /** Human wording: never claims causality the data cannot support. */
  caveat: string;
}

export async function campaignResults(db: Queryable, input: { organizationId: string; campaignId: string; variableCostPerAttendanceCents?: number }): Promise<CampaignResults | null> {
  const org = input.organizationId;
  const camp = await db.query<{ id: string; objective: string; target_class_id: string | null; estimated_reward_cost_cents: number }>(
    "select id, objective, target_class_id, estimated_reward_cost_cents from campaigns where id = $1 and organization_id = $2", [input.campaignId, org]);
  const c = camp.rows[0];
  if (!c) return null;

  const counts = await db.query<{ treatment: number; holdout: number; sent: number; suppressed: number; failed: number }>(
    `select count(*) filter (where ea.arm = 'treatment')::int treatment, count(*) filter (where ea.arm = 'holdout')::int holdout,
            count(*) filter (where cr.status in ('sent', 'converted'))::int sent, count(*) filter (where cr.status = 'suppressed')::int suppressed,
            count(*) filter (where cr.status = 'failed')::int failed
       from experiment_assignments ea left join campaign_recipients cr on cr.campaign_id = ea.campaign_id and cr.member_id = ea.member_id
      where ea.campaign_id = $1 and ea.organization_id = $2`, [c.id, org]);
  const k = counts.rows[0];

  // A "conversion" = at least one booking event in the window. For class-targeted objectives it
  // must be the promoted class; otherwise any booking counts (win-back).
  const targeted = c.objective === "quiet_class" || c.objective === "last_minute_vacancy";
  const conv = await db.query<{ arm: string; converted: number }>(
    `select ea.arm, count(distinct ea.member_id)::int converted
       from experiment_assignments ea
       join campaign_attribution a on a.campaign_id = ea.campaign_id and a.member_id = ea.member_id and a.event_type = 'booking'
       left join reservations r on r.id::text = a.event_ref
      where ea.campaign_id = $1 and ea.organization_id = $2 and ($3::uuid is null or r.class_id = $3::uuid)
      group by ea.arm`, [c.id, org, targeted ? c.target_class_id : null]);
  const convT = conv.rows.find((r) => r.arm === "treatment")?.converted ?? 0;
  const convH = conv.rows.find((r) => r.arm === "holdout")?.converted ?? 0;
  const lift = liftStats({ nTreatment: k.treatment, convertedTreatment: convT, nHoldout: k.holdout, convertedHoldout: convH });

  const ev = await db.query<{ attribution: string; event_type: string; n: number }>(
    `select attribution, event_type, count(*)::int n from campaign_attribution where campaign_id = $1 and organization_id = $2
      and event_type in ('booking', 'attendance') group by 1, 2`, [c.id, org]);
  const n = (a: string, t: string) => ev.rows.find((r) => r.attribution === a && r.event_type === t)?.n ?? 0;

  const revenue = await db.query<{ attribution: string; cents: number }>(
    `select attribution, coalesce(sum(amount_cents), 0)::int cents from revenue_events
      where campaign_id = $1 and organization_id = $2 and amount_cents > 0 group by attribution`, [c.id, org]);
  const rev = (a: string) => revenue.rows.find((r) => r.attribution === a)?.cents ?? 0;

  const costs = await db.query<{ comm: number; reward: number }>(
    `select (select coalesce(sum(cost_cents), 0)::int from notifications where campaign_id = $1 and organization_id = $2 and status in ('sent', 'delivered')) as comm,
            (select coalesce(sum(fulfillment_cost_cents), 0)::int from issued_rewards ir where ir.organization_id = $2 and exists (
               select 1 from loyalty_ledger l join promotions p on p.id = l.promotion_id where p.campaign_id = $1 and l.member_id = ir.member_id and l.organization_id = $2)) as reward`,
    [c.id, org]);

  // Per-member revenue for treatment vs holdout -> incremental revenue estimate (only meaningful with a holdout).
  let incremental: CampaignResults["incrementalRevenueCents"] = null;
  if (k.holdout > 0 && k.treatment > 0) {
    const per = await db.query<{ arm: string; n: number; mean: number; variance: number }>(
      `with m as (select ea.arm, ea.member_id, coalesce(sum(re.amount_cents) filter (where re.amount_cents > 0), 0)::float as rev
                    from experiment_assignments ea left join revenue_events re on re.campaign_id = ea.campaign_id and re.member_id = ea.member_id
                   where ea.campaign_id = $1 and ea.organization_id = $2 group by ea.arm, ea.member_id)
       select arm, count(*)::int n, coalesce(avg(rev), 0)::float mean, coalesce(var_samp(rev), 0)::float variance from m group by arm`, [c.id, org]);
    const t = per.rows.find((r) => r.arm === "treatment");
    const h = per.rows.find((r) => r.arm === "holdout");
    if (t && h) {
      const ml = meanLift(t, h);
      incremental = { estimate: Math.round(ml.total), ciLow: Math.round(ml.ciLow), ciHigh: Math.round(ml.ciHigh) };
    }
  }

  const spend = costs.rows[0].comm + costs.rows[0].reward;
  const varCost = input.variableCostPerAttendanceCents ?? 0;
  const incBookings = lift.reliability === "no_holdout" ? 0 : lift.incrementalConversions;
  return {
    campaignId: c.id, objective: c.objective, sent: k.sent, suppressed: k.suppressed, failed: k.failed, treatment: k.treatment, holdout: k.holdout,
    directBookings: n("direct", "booking"), estimatedBookings: n("estimated", "booking"), attendances: n("direct", "attendance") + n("estimated", "attendance"),
    conversionDefinition: targeted ? "Booked the promoted class after receiving the message" : "Made any booking within the attribution window",
    bookingLift: lift, bookingLiftNote: RELIABILITY_NOTE[lift.reliability],
    grossRevenueCents: { direct: rev("direct"), estimated: rev("estimated") },
    incrementalRevenueCents: incremental,
    costs: { communicationCents: costs.rows[0].comm, rewardFulfillmentCents: costs.rows[0].reward, estimatedRewardCents: c.estimated_reward_cost_cents },
    costPerIncrementalBookingCents: incBookings > 0 ? Math.round(spend / incBookings) : null,
    incrementalContributionCents: incremental ? incremental.estimate - spend - Math.round(incBookings * varCost) : null,
    caveat: lift.reliability === "significant"
      ? "Lift is measured against a randomised holdout and is statistically distinguishable from zero; revenue figures are estimates with intervals, not guarantees."
      : "Do not treat these figures as proven incremental revenue: " + RELIABILITY_NOTE[lift.reliability],
  };
}
