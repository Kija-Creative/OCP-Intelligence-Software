import { redirect } from "next/navigation";
import Link from "next/link";
import { parseRange, staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { loadOverview } from "@/modules/reporting/overview";
import { FilterBar, parseFilters } from "@/components/dashboard/filter-bar";
import { Badge, Card, EmptyState, Meter, Notice, PageHeader, Stat, money, num, pct, tableClass } from "@/components/shared/ui";
import { formatLocal } from "@/lib/time";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Overview" };

export default async function OverviewPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext();
  if (!hasPermission(ctx.session.role, "reports.view")) redirect("/dashboard/rewards");
  const sp = await searchParams;
  const range = parseRange(sp.range, ctx.now);

  const studios = await ctx.run(async (tx) => (await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1 and is_active order by name", [ctx.org.id])).rows);
  const f = parseFilters(sp, { studios: studios.map((s) => s.id) });
  const scope = f.studio ? [f.studio] : ctx.locationScope;

  const m = await ctx.run((tx) => loadOverview(tx, { organizationId: ctx.org.id, from: range.from, to: range.to, now: ctx.now, locationIds: scope, membershipType: f.membership }));
  const o = m.occupancy;
  const noData = o.totalClasses === 0;
  const riskTotal = m.risk.healthy + m.risk.declining + m.risk.at_risk + m.risk.inactive + m.risk.insufficient_history;

  return (
    <>
      <PageHeader title="Overview" subtitle={`${range.label} · every figure is calculated from your records. Estimates are labelled.`} />
      <FilterBar range={range.days} studio={f.studio} studios={studios.map((s) => ({ value: s.id, label: s.name }))} membership={f.membership} />

      {noData ? (
        <EmptyState title="No classes in this range">Classes appear here once the booking system has synced, or after the demonstration dataset loads.</EmptyState>
      ) : (
        <div className="space-y-8">
          <section aria-labelledby="occ" className="space-y-3">
            <h2 id="occ" className="text-xl font-extrabold uppercase text-brand">Occupancy</h2>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Classes" value={num(o.totalClasses - o.canceledClasses)} hint={`${num(o.completedClasses)} held · ${num(o.upcomingClasses)} upcoming · ${num(o.canceledClasses)} canceled (excluded)`} />
              <Stat label="Reserved occupancy" value={pct(o.reservedOccupancy)} hint="Confirmed reservations ÷ bookable spots" />
              <Stat label="Attended occupancy" value={pct(o.attendedOccupancy)} hint="Verified check-ins ÷ bookable spots, held classes" />
              <Stat label="Open spots ahead" value={num(o.availableSpotsUpcoming)} hint={`${num(o.confirmedUpcoming)} of ${num(o.bookableCapacityUpcoming)} spots reserved`} />
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <Stat label="No-show rate" value={pct(o.noShowRate, 1)} hint="No-shows ÷ (check-ins + no-shows)" />
              <Stat label="Cancellation rate" value={pct(o.cancellationRate, 1)} hint="Canceled ÷ (confirmed + canceled)" />
              <Stat label="Avg booking lead time" value={o.avgLeadHours === null ? "–" : `${Math.round(o.avgLeadHours)} h`} hint="Booking to class start" />
            </div>
          </section>

          <section aria-labelledby="ret" className="grid gap-4 lg:grid-cols-3">
            <h2 id="ret" className="sr-only">Retention</h2>
            <Card title="Member risk" className="lg:col-span-2" action={<Link className="font-semibold text-brand underline" href="/dashboard/retention">Details</Link>}>
              {riskTotal === 0 ? (
                <EmptyState title="Risk not evaluated yet">Run the “evaluate member risk” job from Automations.</EmptyState>
              ) : (
                <div className="space-y-3">
                  {([["at_risk", "At risk", "bad"], ["declining", "Declining", "warn"], ["inactive", "Inactive", "neutral"], ["healthy", "Healthy", "good"], ["insufficient_history", "Insufficient history", "neutral"]] as const).map(([k, label, tone]) => (
                    <div key={k} className="grid grid-cols-[9rem_1fr_3rem] items-center gap-3">
                      <Badge tone={tone}>{label}</Badge>
                      <Meter value={m.risk[k]} max={riskTotal} label={label} tone={k === "at_risk" ? "bad" : k === "declining" ? "accent" : "brand"} />
                      <span className="text-right font-bold tabular-nums">{num(m.risk[k])}</span>
                    </div>
                  ))}
                  <p className="text-sm text-muted">Explainable heuristic evaluated {m.risk.evaluatedOn}. Not a validated churn prediction.</p>
                </div>
              )}
            </Card>
            <div className="space-y-4">
              <Stat label="Membership revenue exposed" value={money(m.revenue.membershipExposureAtRiskCents)} estimate hint="Monthly price of active unlimited members who are at risk, declining or inactive. Exposure, not a forecast." />
            </div>
          </section>

          <section aria-labelledby="loy" className="space-y-3">
            <h2 id="loy" className="text-xl font-extrabold uppercase text-brand">Loyalty</h2>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Active loyalty members" value={num(m.loyalty.activeMembers)} hint={`${num(m.loyalty.enrolledInRange)} joined in range`} />
              <Stat label="Stamps earned" value={num(m.loyalty.stampsEarned + m.loyalty.bonusStamps)} hint={`${num(m.loyalty.bonusStamps)} from bonus promotions`} />
              <Stat label="Rewards issued / redeemed" value={`${num(m.loyalty.rewardsIssued)} / ${num(m.loyalty.rewardsRedeemed)}`} hint="In range" />
              <Stat label="Reward liability" value={money(m.loyalty.liabilityCents)} hint={`${num(m.loyalty.outstandingRewards)} unredeemed rewards at fulfillment cost`} />
            </div>
            <p className="text-sm text-muted">Redeemed in range: fulfillment cost {money(m.loyalty.redeemedFulfillmentCents)} · retail value {money(m.loyalty.redeemedRetailCents)} (reported separately).</p>
          </section>

          <section aria-labelledby="cmp" className="space-y-3">
            <h2 id="cmp" className="text-xl font-extrabold uppercase text-brand">Campaigns & revenue</h2>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Messages sent" value={num(m.campaigns.sent)} hint={`${money(m.campaigns.communicationCostCents)} delivery cost`} />
              <Stat label="Direct campaign bookings" value={num(m.campaigns.directBookings)} hint="Booked the promoted class after the message. Not proof of cause." />
              <Stat label="Awaiting approval" value={num(m.campaigns.pendingApproval)} hint={`${num(m.campaigns.running)} running`} />
              <Stat label="Paid sales in range" value={money(m.revenue.purchasesCents)} hint={m.revenue.byKind.slice(0, 3).map((k) => `${k.kind.replace("_", " ")} ${money(k.cents)}`).join(" · ") || "No purchases"} />
            </div>
            <Notice tone="info" title="Incremental revenue">
              Incremental booking and revenue lift is only reported per campaign, against a randomised holdout group, on the campaign results page. It is deliberately not summed here.
            </Notice>
          </section>

          <Card title="Quiet classes in the next 48 hours" action={<Link className="font-semibold text-brand underline" href="/dashboard/classes">All classes</Link>} padded={false}>
            {m.quietClasses.length === 0 ? (
              <div className="p-5"><EmptyState title="No quiet classes ahead">Nothing upcoming is below the low-occupancy threshold.</EmptyState></div>
            ) : (
              <ScrollRegion className={tableClass.wrap + " border-0"}>
                <table className={tableClass.table}>
                  <thead><tr>{["Class", "Studio", "Starts", "Reserved", "Typical for this slot"].map((h) => <th key={h} className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {m.quietClasses.map((c) => (
                      <tr key={c.classId}>
                        <td className={tableClass.td}><Link className="font-semibold text-brand underline" href={`/dashboard/classes/${c.classId}`}>{c.className}</Link><div className="text-sm text-muted">{c.instructorName}</div></td>
                        <td className={tableClass.td}>{c.locationName}</td>
                        <td className={tableClass.td}>{formatLocal(c.startsAt, ctx.org.tz)}<div className="text-sm text-muted">in {Math.round(c.hoursUntil)} h</div></td>
                        <td className={tableClass.td}><span className="font-bold tabular-nums">{c.confirmed}/{c.bookableCapacity}</span> <Badge tone="warn">{pct(c.fillPct)}</Badge></td>
                        <td className={tableClass.td}>{c.historicalFillPct === null ? "–" : pct(c.historicalFillPct)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
          </Card>
        </div>
      )}
    </>
  );
}
