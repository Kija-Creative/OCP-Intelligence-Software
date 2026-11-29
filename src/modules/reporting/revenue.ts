import type { Queryable } from "@/lib/database/types";
import { campaignResults, type CampaignResults } from "@/modules/attribution/service";
import { inOrder } from "@/modules/loyalty/admin";
import { DEFAULT_COST_CONFIG, mergeConfig, type CostConfig } from "@/config/defaults";

/**
 * Revenue intelligence. Four kinds of numbers are kept apart on purpose:
 *   RECORDED   paid sales from purchase_records (net of refunds)
 *   COUNTED    attendance paid with an existing class pack or unlimited membership (counted, never priced)
 *   COST       reward fulfillment cost, message delivery cost (retail value is reported separately)
 *   MODELLED   campaign lift against a randomised holdout (an estimate, with its reliability)
 * Observational correlations are NOT causal revenue. Nothing here sums attributed revenue into a headline.
 */

export interface RevenueFilters {
  organizationId: string;
  from: Date;
  to: Date;
  now: Date;
  /** Studios to limit studio-aware figures to (undefined = all). */
  studios?: string[];
  /** unlimited | class_pack | intro_offer | drop_in */
  membership?: string;
}

/** Filter values are membership types; purchases are classified by purchase kind. */
const KINDS_FOR_MEMBERSHIP: Record<string, string[]> = {
  unlimited: ["membership"], class_pack: ["class_pack"], intro_offer: ["intro_offer"], drop_in: ["drop_in"],
};

export interface PurchaseLine { kind: string; count: number; grossCents: number; refundedCents: number; netCents: number }

export interface RevenueSummary {
  purchases: PurchaseLine[];
  paidDropIns: PurchaseLine;
  newClassPacks: PurchaseLine;
  introOffers: PurchaseLine;
  memberships: PurchaseLine;
  otherPurchases: PurchaseLine;
  totalNetCents: number;
  /** Verified attended classes, by what the member paid with. Counted, not priced. */
  attendance: { classPack: number; unlimited: number; introOffer: number; dropIn: number; other: number; total: number };
  rewards: { redeemedCount: number; fulfillmentCostCents: number; retailValueCents: number };
  communication: { costCents: number; sent: number };
  membershipExposureAtRiskCents: number;
  /** Revenue events already recorded by campaign attribution, by type and attribution class. */
  recorded: { eventType: string; attribution: string; count: number; cents: number }[];
}

const zero = (kind: string): PurchaseLine => ({ kind, count: 0, grossCents: 0, refundedCents: 0, netCents: 0 });

export async function revenueSummary(q: Queryable, f: RevenueFilters): Promise<RevenueSummary> {
  const org = f.organizationId;
  const [from, to, now] = [f.from.toISOString(), f.to.toISOString(), f.now.toISOString()];
  const studios = f.studios?.length ? f.studios : null;
  const kinds = f.membership ? (KINDS_FOR_MEMBERSHIP[f.membership] ?? []) : null;
  const upper = f.to < f.now ? to : now; // costs and attendance only exist up to now

  const [purch, att, rewards, comm, exposure, recorded] = await inOrder([
    () => q.query<{ kind: string; n: number; gross: number; refunded: number }>(
      `select kind, count(*)::int n, coalesce(sum(amount_cents), 0)::int gross, coalesce(sum(refunded_cents), 0)::int refunded
         from purchase_records where organization_id = $1 and purchased_at >= $2 and purchased_at < $3
          and ($4::uuid[] is null or location_id = any($4::uuid[])) and ($5::text[] is null or kind = any($5::text[])) group by kind`,
      [org, from, upper, studios, kinds]),
    () => q.query<{ payment_type: string; n: number }>(
      `select r.payment_type, count(*)::int n
         from attendance_events ae join reservations r on r.id = ae.reservation_id
        where ae.organization_id = $1 and ae.status = 'checked_in' and ae.verified and ae.occurred_at >= $2 and ae.occurred_at < $3
          and ($4::uuid[] is null or ae.location_id = any($4::uuid[])) group by 1`, [org, from, upper, studios]),
    () => q.query<{ n: number; cost: number; retail: number }>(
      `select count(*)::int n, coalesce(sum(rd.fulfillment_cost_cents), 0)::int cost, coalesce(sum(ir.retail_value_cents), 0)::int retail
         from reward_redemptions rd join issued_rewards ir on ir.id = rd.issued_reward_id
        where rd.organization_id = $1 and rd.redeemed_at >= $2 and rd.redeemed_at < $3 and ($4::uuid[] is null or rd.location_id = any($4::uuid[]))`,
      [org, from, upper, studios]),
    () => q.query<{ cost: number; n: number }>(
      `select coalesce(sum(cost_cents), 0)::int cost, count(*)::int n from notifications
        where organization_id = $1 and status in ('sent', 'delivered') and sent_at >= $2 and sent_at < $3`, [org, from, upper]),
    () => q.query<{ cents: number }>(
      `with latest as (select distinct on (member_id) member_id, classification from member_risk_snapshots where organization_id = $1 order by member_id, as_of desc)
       select coalesce(sum(cm.price_cents), 0)::int cents
         from latest l join (select distinct on (member_id) * from membership_snapshots where organization_id = $1
                              order by member_id, case status when 'active' then 1 when 'frozen' then 2 else 3 end, as_of desc) cm on cm.member_id = l.member_id
        where l.classification in ('at_risk', 'declining', 'inactive') and cm.membership_type = 'unlimited' and cm.status = 'active'`, [org]),
    () => q.query<{ event_type: string; attribution: string; n: number; cents: number }>(
      `select event_type, attribution, count(*)::int n, coalesce(sum(amount_cents), 0)::int cents from revenue_events
        where organization_id = $1 and occurred_at >= $2 and occurred_at < $3 group by 1, 2 order by 1, 2`, [org, from, upper]),
  ]);

  const line = (kind: string) => {
    const r = purch.rows.find((x) => x.kind === kind);
    return r ? { kind, count: r.n, grossCents: r.gross, refundedCents: r.refunded, netCents: r.gross - r.refunded } : zero(kind);
  };
  const named = new Set(["drop_in", "class_pack", "intro_offer", "membership"]);
  const rest = purch.rows.filter((r) => !named.has(r.kind));
  const otherPurchases: PurchaseLine = rest.reduce((s, r) => ({ kind: "other", count: s.count + r.n, grossCents: s.grossCents + r.gross, refundedCents: s.refundedCents + r.refunded, netCents: s.netCents + r.gross - r.refunded }), zero("other"));
  const a = (t: string) => att.rows.find((r) => r.payment_type === t)?.n ?? 0;
  const attTotal = att.rows.reduce((s, r) => s + r.n, 0);

  return {
    purchases: purch.rows.map((r) => ({ kind: r.kind, count: r.n, grossCents: r.gross, refundedCents: r.refunded, netCents: r.gross - r.refunded })).sort((x, y) => y.netCents - x.netCents),
    paidDropIns: line("drop_in"), newClassPacks: line("class_pack"), introOffers: line("intro_offer"), memberships: line("membership"), otherPurchases,
    totalNetCents: purch.rows.reduce((s, r) => s + r.gross - r.refunded, 0),
    attendance: { classPack: a("class_pack"), unlimited: a("unlimited"), introOffer: a("intro_offer"), dropIn: a("drop_in"), other: attTotal - a("class_pack") - a("unlimited") - a("intro_offer") - a("drop_in"), total: attTotal },
    rewards: { redeemedCount: rewards.rows[0].n, fulfillmentCostCents: rewards.rows[0].cost, retailValueCents: rewards.rows[0].retail },
    communication: { costCents: comm.rows[0].cost, sent: comm.rows[0].n },
    membershipExposureAtRiskCents: exposure.rows[0].cents,
    recorded: recorded.rows.map((r) => ({ eventType: r.event_type, attribution: r.attribution, count: r.n, cents: r.cents })),
  };
}

// ---------------------------------------------------------------------------
// Per-campaign results table
// ---------------------------------------------------------------------------

export interface CampaignReportRow {
  id: string;
  name: string;
  objective: string;
  status: string;
  results: CampaignResults;
  /** Holdout members' bookings/revenue: kept for comparison, NEVER claimed for the campaign. */
  unattributed: { bookings: number; revenueCents: number };
}

/** Campaigns relevant to a range: running now, created in range, or with a message sent in range. */
export async function campaignsInRange(q: Queryable, i: { organizationId: string; from: Date; to: Date; studios?: string[]; limit?: number }) {
  const { rows } = await q.query<{ id: string; name: string; objective: string; status: string; created_at: Date; holdout_pct: number }>(
    `select c.id, c.name, c.objective, c.status, c.created_at, c.holdout_pct
       from campaigns c
      where c.organization_id = $1 and c.status in ('running', 'paused', 'completed', 'canceled')
        and (c.status = 'running' or (c.created_at >= $2 and c.created_at < $3)
             or exists (select 1 from notifications n where n.campaign_id = c.id and n.sent_at >= $2 and n.sent_at < $3))
        and ($4::uuid[] is null or cardinality(c.location_ids) = 0 or c.location_ids && $4::uuid[])
      order by c.created_at desc, c.id limit $5`,
    [i.organizationId, i.from.toISOString(), i.to.toISOString(), i.studios?.length ? i.studios : null, i.limit ?? 200]);
  return rows;
}

export async function campaignReportRows(
  q: Queryable, i: { organizationId: string; from: Date; to: Date; studios?: string[]; limit?: number },
): Promise<CampaignReportRow[]> {
  const camps = await campaignsInRange(q, i);
  if (camps.length === 0) return [];
  const cfg = await q.query<{ cost_config: unknown }>("select cost_config from organization_settings where organization_id = $1", [i.organizationId]);
  const cost: CostConfig = mergeConfig(DEFAULT_COST_CONFIG, cfg.rows[0]?.cost_config);
  const ids = camps.map((c) => c.id);
  const [bk, rv] = await inOrder([
    () => q.query<{ campaign_id: string; n: number }>(
      `select campaign_id, count(*)::int n from campaign_attribution
        where organization_id = $1 and campaign_id = any($2::uuid[]) and attribution = 'unattributed' and event_type = 'booking' group by 1`, [i.organizationId, ids]),
    () => q.query<{ campaign_id: string; cents: number }>(
      `select campaign_id, coalesce(sum(amount_cents) filter (where amount_cents > 0), 0)::int cents from revenue_events
        where organization_id = $1 and campaign_id = any($2::uuid[]) and attribution = 'unattributed' group by 1`, [i.organizationId, ids]),
  ]);
  const out: CampaignReportRow[] = [];
  for (const c of camps) {
    const results = await campaignResults(q, { organizationId: i.organizationId, campaignId: c.id, variableCostPerAttendanceCents: cost.variableCostPerAttendanceCents });
    if (!results) continue;
    out.push({ id: c.id, name: c.name, objective: c.objective, status: c.status, results,
      unattributed: { bookings: bk.rows.find((r) => r.campaign_id === c.id)?.n ?? 0, revenueCents: rv.rows.find((r) => r.campaign_id === c.id)?.cents ?? 0 } });
  }
  return out;
}
