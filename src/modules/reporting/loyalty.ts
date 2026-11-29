import type { Queryable } from "@/lib/database/types";
import { addLocalDays, localParts, startOfLocalWeek } from "@/lib/time";
import { inOrder, listPromotions, listRewardRules, loadProgramView, type PromotionView, type ProgramView, type RewardRuleView } from "@/modules/loyalty/admin";

/**
 * Loyalty program overview for the management dashboard. Everything is read from the database
 * at request time. Reward COST (what it costs the studio to fulfil) and RETAIL value are always
 * reported separately: retail value is not a cost and is never summed into liability.
 */

export interface WeeklyStamps { weekStart: string; earned: number; bonus: number }

export interface LoyaltyOverview {
  program: ProgramView | null;
  rules: RewardRuleView[];
  accounts: { total: number; active: number; suspended: number; closed: number; enrolledInRange: number };
  stampsWeekly: WeeklyStamps[];
  stampTotals: { earned: number; bonus: number; adjustments: number };
  funnel: { issued: number; redeemed: number; expired: number; voided: number; available: number };
  redeemedInRange: { count: number; fulfillmentCostCents: number; retailValueCents: number };
  liability: { outstandingCount: number; costCents: number; retailCents: number };
  adjustments: { id: string; at: Date; memberFirstName: string; staffName: string; delta: number; reason: string }[];
  promotions: PromotionView[];
}

const localDay = (d: Date, tz: string) => {
  const p = localParts(d, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
};

/** Monday-start local week labels covering [from, to), so quiet weeks show as zero rather than vanishing. */
export function weekStarts(from: Date, to: Date, tz: string): string[] {
  const out: string[] = [];
  let cursor = startOfLocalWeek(from, tz);
  for (let i = 0; i < 60 && cursor < to; i++) {
    out.push(localDay(cursor, tz));
    cursor = addLocalDays(cursor, 7, tz);
  }
  return out;
}

export async function loyaltyOverview(
  q: Queryable, i: { organizationId: string; from: Date; to: Date; now: Date; tz: string },
): Promise<LoyaltyOverview> {
  const org = i.organizationId;
  const upper = i.to < i.now ? i.to : i.now; // never chart the future
  const iso = (d: Date) => d.toISOString();

  const [program, rules, promotions] = await inOrder([
    () => loadProgramView(q, org),
    () => listRewardRules(q, org),
    () => listPromotions(q, { organizationId: org, now: i.now }),
  ]);

  const [acct, weekly, funnel, redeemed, liability, adj] = await inOrder([
    () => q.query<{ total: number; active: number; suspended: number; closed: number; enrolled: number }>(
      `select count(*)::int total, count(*) filter (where status = 'active')::int active, count(*) filter (where status = 'suspended')::int suspended,
              count(*) filter (where status = 'closed')::int closed, count(*) filter (where enrolled_at >= $2 and enrolled_at < $3)::int enrolled
         from loyalty_accounts where organization_id = $1`, [org, iso(i.from), iso(upper)]),
    // A stamp belongs to the week of the CLASS it was earned in (attendance time), falling back to when the entry was posted.
    () => q.query<{ week: string; earned: number; bonus: number; adjustments: number }>(
      `select to_char(date_trunc('week', coalesce(ae.occurred_at, l.created_at) at time zone $4), 'YYYY-MM-DD') as week,
              coalesce(sum(l.stamps) filter (where l.entry_type in ('earn', 'historical_credit')), 0)::int as earned,
              coalesce(sum(l.stamps) filter (where l.entry_type = 'bonus'), 0)::int as bonus,
              coalesce(sum(l.stamps) filter (where l.entry_type in ('adjustment', 'reversal')), 0)::int as adjustments
         from loyalty_ledger l left join attendance_events ae on ae.id = l.attendance_event_id
        where l.organization_id = $1 and coalesce(ae.occurred_at, l.created_at) >= $2 and coalesce(ae.occurred_at, l.created_at) < $3
        group by 1 order by 1`, [org, iso(i.from), iso(upper), i.tz]),
    () => q.query<{ issued: number; redeemed: number; expired: number; voided: number; available: number }>(
      `select count(*)::int issued,
              count(*) filter (where status = 'redeemed')::int redeemed,
              count(*) filter (where status = 'expired' or (status = 'available' and expires_at is not null and expires_at <= $4))::int expired,
              count(*) filter (where status = 'voided')::int voided,
              count(*) filter (where status = 'available' and (expires_at is null or expires_at > $4))::int available
         from issued_rewards where organization_id = $1 and issued_at >= $2 and issued_at < $3`, [org, iso(i.from), iso(upper), iso(i.now)]),
    () => q.query<{ n: number; cost: number; retail: number }>(
      `select count(*)::int n, coalesce(sum(rd.fulfillment_cost_cents), 0)::int cost, coalesce(sum(ir.retail_value_cents), 0)::int retail
         from reward_redemptions rd join issued_rewards ir on ir.id = rd.issued_reward_id
        where rd.organization_id = $1 and rd.redeemed_at >= $2 and rd.redeemed_at < $3`, [org, iso(i.from), iso(upper)]),
    // Liability: unredeemed, unexpired rewards at the cost snapshotted when each was issued.
    () => q.query<{ n: number; cost: number; retail: number }>(
      `select count(*)::int n, coalesce(sum(fulfillment_cost_cents), 0)::int cost, coalesce(sum(retail_value_cents), 0)::int retail
         from issued_rewards where organization_id = $1 and status = 'available' and (expires_at is null or expires_at > $2)`, [org, iso(i.now)]),
    () => q.query<{ id: string; created_at: Date; first_name: string; staff: string; delta: number; reason: string }>(
      `select sa.id, sa.created_at, m.first_name, su.full_name as staff, sa.stamps_delta as delta, sa.reason
         from staff_adjustments sa join members m on m.id = sa.member_id join staff_users su on su.id = sa.staff_user_id
        where sa.organization_id = $1 order by sa.created_at desc, sa.id limit 10`, [org]),
  ]);

  const byWeek = new Map(weekly.rows.map((r) => [r.week, r] as const));
  const stampsWeekly = weekStarts(i.from, upper, i.tz).map((w) => ({ weekStart: w, earned: byWeek.get(w)?.earned ?? 0, bonus: byWeek.get(w)?.bonus ?? 0 }));
  const a = acct.rows[0];
  return {
    program, rules,
    accounts: { total: a.total, active: a.active, suspended: a.suspended, closed: a.closed, enrolledInRange: a.enrolled },
    stampsWeekly,
    stampTotals: {
      earned: weekly.rows.reduce((s, r) => s + r.earned, 0), bonus: weekly.rows.reduce((s, r) => s + r.bonus, 0),
      adjustments: weekly.rows.reduce((s, r) => s + r.adjustments, 0),
    },
    funnel: funnel.rows[0],
    redeemedInRange: { count: redeemed.rows[0].n, fulfillmentCostCents: redeemed.rows[0].cost, retailValueCents: redeemed.rows[0].retail },
    liability: { outstandingCount: liability.rows[0].n, costCents: liability.rows[0].cost, retailCents: liability.rows[0].retail },
    adjustments: adj.rows.map((r) => ({ id: r.id, at: r.created_at, memberFirstName: r.first_name, staffName: r.staff, delta: r.delta, reason: r.reason })),
    promotions,
  };
}
