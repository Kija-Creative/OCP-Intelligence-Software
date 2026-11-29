import type { Queryable } from "@/lib/database/types";
import { occupancyOverview, upcomingClasses, type OccupancyOverview, type UpcomingClass } from "@/modules/occupancy/service";
import { loadOccupancyConfig } from "@/modules/occupancy/service";

/**
 * Executive overview metrics. Every figure is computed from database records at request
 * time; items that are estimates or not yet measurable are labelled as such in the result so
 * the UI cannot present them as recorded facts.
 */
export interface OverviewInput {
  organizationId: string;
  from: Date;
  to: Date;
  now: Date;
  locationIds?: string[];
  instructorId?: string;
  classTypeId?: string;
  membershipType?: string;
}

export interface RiskCounts { healthy: number; declining: number; at_risk: number; inactive: number; insufficient_history: number; evaluatedOn: string | null }

export interface OverviewMetrics {
  occupancy: OccupancyOverview;
  quietClasses: UpcomingClass[];
  risk: RiskCounts;
  loyalty: {
    activeMembers: number;
    enrolledInRange: number;
    stampsEarned: number;
    bonusStamps: number;
    rewardsIssued: number;
    rewardsRedeemed: number;
    outstandingRewards: number;
    /** Cost to fulfil rewards issued but not yet redeemed (configured fulfillment cost, not retail value). */
    liabilityCents: number;
    redeemedFulfillmentCents: number;
    redeemedRetailCents: number;
  };
  campaigns: { sent: number; directBookings: number; running: number; pendingApproval: number; communicationCostCents: number };
  revenue: { purchasesCents: number; byKind: { kind: string; cents: number; count: number }[]; membershipExposureAtRiskCents: number };
}

export async function loadOverview(q: Queryable, i: OverviewInput): Promise<OverviewMetrics> {
  const org = i.organizationId;
  const loc = i.locationIds?.length ? i.locationIds : null;
  const f = { organizationId: org, from: i.from, to: i.to, now: i.now, locationIds: i.locationIds, instructorId: i.instructorId, classTypeId: i.classTypeId, membershipType: i.membershipType };
  const occupancy = await occupancyOverview(q, f);

  const { cfg } = await loadOccupancyConfig(q, org);
  const upcoming = await upcomingClasses(q, { organizationId: org, now: i.now, withinHours: 48, locationIds: i.locationIds });
  const quietClasses = upcoming.filter((c) => c.fillPct < cfg.lowOccupancyThreshold && c.remaining >= cfg.minOpenSpots).slice(0, 8);

  const riskRows = await q.query<{ classification: keyof RiskCounts; n: number; as_of: string }>(
    `with latest as (select distinct on (member_id) member_id, classification, as_of::text as as_of from member_risk_snapshots
                      where organization_id = $1 order by member_id, as_of desc)
     select classification, count(*)::int n, max(as_of) as as_of from latest group by 1`, [org]);
  const risk: RiskCounts = { healthy: 0, declining: 0, at_risk: 0, inactive: 0, insufficient_history: 0, evaluatedOn: null };
  for (const r of riskRows.rows) { (risk as unknown as Record<string, number>)[r.classification] = r.n; risk.evaluatedOn = r.as_of; }

  // Sequential on purpose: one transaction handle is ONE connection, and pg 9 will not queue concurrent queries on it.
  const acct = await q.query<{ active: number; enrolled: number }>(
      `select count(*) filter (where status = 'active')::int active, count(*) filter (where enrolled_at >= $2 and enrolled_at < $3)::int enrolled
         from loyalty_accounts where organization_id = $1`, [org, i.from.toISOString(), i.now.toISOString()]);
  const ledger = await q.query<{ stamps: number; bonus: number }>(
      `select coalesce(sum(stamps) filter (where entry_type in ('earn', 'historical_credit')), 0)::int stamps,
              coalesce(sum(stamps) filter (where entry_type = 'bonus'), 0)::int bonus
         from loyalty_ledger where organization_id = $1 and created_at >= $2 and created_at < $3`, [org, i.from.toISOString(), i.now.toISOString()]);
  const issued = await q.query<{ n: number }>("select count(*)::int n from issued_rewards where organization_id = $1 and issued_at >= $2 and issued_at < $3", [org, i.from.toISOString(), i.now.toISOString()]);
  const redeemed = await q.query<{ n: number; cost: number; retail: number }>(
      `select count(*)::int n, coalesce(sum(rr.fulfillment_cost_cents), 0)::int cost, coalesce(sum(ir.retail_value_cents), 0)::int retail
         from reward_redemptions rr join issued_rewards ir on ir.id = rr.issued_reward_id
        where rr.organization_id = $1 and rr.redeemed_at >= $2 and rr.redeemed_at < $3`, [org, i.from.toISOString(), i.now.toISOString()]);
  const outstanding = await q.query<{ n: number; cost: number }>(
      "select count(*)::int n, coalesce(sum(fulfillment_cost_cents), 0)::int cost from issued_rewards where organization_id = $1 and status = 'available'", [org]);
  const camp = await q.query<{ sent: number; direct: number; running: number; pending: number; cost: number }>(
      `select (select count(*)::int from notifications where organization_id = $1 and status in ('sent', 'delivered') and sent_at >= $2 and sent_at < $3 and campaign_id is not null) sent,
              (select count(*)::int from campaign_attribution where organization_id = $1 and attribution = 'direct' and event_type = 'booking' and occurred_at >= $2 and occurred_at < $3) direct,
              (select count(*)::int from campaigns where organization_id = $1 and status = 'running') running,
              (select count(*)::int from campaigns where organization_id = $1 and status = 'pending_approval') pending,
              (select coalesce(sum(cost_cents), 0)::int from notifications where organization_id = $1 and status in ('sent', 'delivered') and sent_at >= $2 and sent_at < $3) cost`,
      [org, i.from.toISOString(), i.now.toISOString()]);
  const rev = await q.query<{ kind: string; cents: number; n: number }>(
      `select kind, coalesce(sum(amount_cents - refunded_cents), 0)::int cents, count(*)::int n from purchase_records
        where organization_id = $1 and purchased_at >= $2 and purchased_at < $3 and ($4::uuid[] is null or location_id = any($4::uuid[]))
        group by kind order by cents desc`, [org, i.from.toISOString(), i.now.toISOString(), loc]);
  const exposure = await q.query<{ cents: number }>(
      `with latest as (select distinct on (member_id) member_id, classification from member_risk_snapshots where organization_id = $1 order by member_id, as_of desc)
       select coalesce(sum(cm.price_cents), 0)::int cents
         from latest l join (select distinct on (member_id) * from membership_snapshots where organization_id = $1
                              order by member_id, case status when 'active' then 1 when 'frozen' then 2 else 3 end, as_of desc) cm on cm.member_id = l.member_id
        where l.classification in ('at_risk', 'declining', 'inactive') and cm.membership_type = 'unlimited' and cm.status = 'active'`, [org]);


  return {
    occupancy, quietClasses, risk,
    loyalty: {
      activeMembers: acct.rows[0].active, enrolledInRange: acct.rows[0].enrolled, stampsEarned: ledger.rows[0].stamps, bonusStamps: ledger.rows[0].bonus,
      rewardsIssued: issued.rows[0].n, rewardsRedeemed: redeemed.rows[0].n, outstandingRewards: outstanding.rows[0].n, liabilityCents: outstanding.rows[0].cost,
      redeemedFulfillmentCents: redeemed.rows[0].cost, redeemedRetailCents: redeemed.rows[0].retail,
    },
    campaigns: { sent: camp.rows[0].sent, directBookings: camp.rows[0].direct, running: camp.rows[0].running, pendingApproval: camp.rows[0].pending, communicationCostCents: camp.rows[0].cost },
    revenue: { purchasesCents: rev.rows.reduce((s, r) => s + r.cents, 0), byKind: rev.rows.map((r) => ({ kind: r.kind, cents: r.cents, count: r.n })), membershipExposureAtRiskCents: exposure.rows[0].cents },
  };
}
