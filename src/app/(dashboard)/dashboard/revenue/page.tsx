import { parseRange, staffContext } from "@/lib/context";
import { FilterBar, parseFilters } from "@/components/dashboard/filter-bar";
import { Badge, EmptyState, ErrorState, Notice, PageHeader, Stat, money, num, pct, tableClass } from "@/components/shared/ui";
import { inOrder } from "@/modules/loyalty/admin";
import { campaignReportRows, revenueSummary, type CampaignReportRow } from "@/modules/reporting/revenue";
import type { Reliability } from "@/modules/attribution/stats";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Revenue" };

const RELIABILITY: Record<Reliability, { label: string; tone: "good" | "neutral" | "warn" | "bad" }> = {
  significant: { label: "Distinguishable from holdout", tone: "good" },
  not_significant: { label: "No confirmed effect", tone: "neutral" },
  insufficient_sample: { label: "Insufficient sample", tone: "warn" },
  no_holdout: { label: "No holdout: observational only", tone: "warn" },
};
const ATTRIBUTION_TONE = { direct: "good", estimated: "info", unattributed: "neutral" } as const;
const EVENT_LABEL: Record<string, string> = {
  paid_drop_in: "Paid drop-in", class_pack_purchase: "Class pack / intro purchase", class_pack_redemption: "Class pack redemption", unlimited_attendance: "Unlimited attendance",
  membership_purchase: "Membership purchase", membership_reactivation: "Membership reactivation", membership_retained: "Membership retained",
  reward_fulfillment_cost: "Reward fulfillment cost", communication_cost: "Communication cost",
};
const pp = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)} pp`;

function LiftCell({ row }: { row: CampaignReportRow }) {
  const r = row.results;
  const l = r.bookingLift;
  const rel = RELIABILITY[l.reliability];
  return (
    <div className="space-y-1">
      <Badge tone={rel.tone}>{rel.label}</Badge>
      {l.reliability === "no_holdout" ? (
        <p className="text-sm text-muted">No lift can be computed. Bookings after the message are correlation, not proof the message caused them.</p>
      ) : (
        <>
          <p className="font-bold tabular-nums">{pp(l.lift)} <span className="font-normal text-muted">({pp(l.ciLow)} to {pp(l.ciHigh)}, 95% interval)</span></p>
          <p className="text-sm text-muted">Treated {pct(l.rateTreatment, 1)} vs holdout {pct(l.rateHoldout, 1)} booked.</p>
          <p className="text-sm text-muted">{r.bookingLiftNote}</p>
        </>
      )}
    </div>
  );
}

export default async function RevenuePage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const sp = await searchParams;
  const range = parseRange(sp.range, ctx.now);

  let studios: { id: string; name: string }[] = [];
  let data: Awaited<ReturnType<typeof load>> | null = null;
  let f = parseFilters(sp, { studios: [] });
  try {
    studios = await ctx.run(async (tx) => (await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1 and is_active order by name", [ctx.org.id])).rows);
    f = parseFilters(sp, { studios: studios.map((s) => s.id) });
    data = await load();
  } catch {
    data = null;
  }
  async function load() {
    const scope = f.studio ? [f.studio] : ctx.locationScope;
    return ctx.run(async (tx) => {
      const [summary, campaigns] = await inOrder([
        () => revenueSummary(tx, { organizationId: ctx.org.id, from: range.from, to: range.to, now: ctx.now, studios: scope, membership: f.membership }),
        () => campaignReportRows(tx, { organizationId: ctx.org.id, from: range.from, to: range.to, studios: scope }),
      ]);
      return { summary, campaigns };
    });
  }

  const filter = <FilterBar range={range.days} studio={f.studio} studios={studios.map((s) => ({ value: s.id, label: s.name }))} membership={f.membership} />;
  const header = <PageHeader title="Revenue" subtitle={`${range.label} · recorded sales, counted attendance, costs and modelled campaign lift are kept separate.`} />;
  if (!data) return (<>{header}{filter}<ErrorState title="Revenue figures could not load">Please refresh the page.</ErrorState></>);
  const { summary: s, campaigns } = data;
  const filtered = Boolean(f.studio || f.membership);

  return (
    <>
      {header}
      {filter}
      <div className="space-y-8">
        <Notice tone="info" title="What these numbers are, and are not">
          <strong>Recorded</strong> sales come from purchase records, net of refunds. <strong>Counted</strong> attendance (existing class packs, unlimited) is a count, never priced. <strong>Costs</strong> are reported separately from retail value.
          Campaign figures that follow a message are <strong>observational correlations, not causal revenue</strong>; only a lift measured against a randomised holdout estimates impact, and its reliability is stated each time.
          {filtered && <> Studio and membership filters narrow purchases, attendance and rewards; message costs, membership exposure and campaigns are organization-wide.</>}
        </Notice>

        <section aria-labelledby="rev-sales" className="space-y-3">
          <h2 id="rev-sales" className="text-xl font-extrabold uppercase text-brand">Recorded sales (net of refunds)</h2>
          {s.purchases.length === 0 ? (
            <EmptyState title="No purchases in this range">Paid sales appear once purchase records have synced from the booking system.</EmptyState>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Paid drop-ins" value={money(s.paidDropIns.netCents)} hint={`${num(s.paidDropIns.count)} sold${s.paidDropIns.refundedCents ? ` · ${money(s.paidDropIns.refundedCents)} refunded` : ""}`} />
              <Stat label="New class packs" value={money(s.newClassPacks.netCents)} hint={`${num(s.newClassPacks.count)} sold · intro offers ${money(s.introOffers.netCents)} (${num(s.introOffers.count)}) shown separately`} />
              <Stat label="Memberships" value={money(s.memberships.netCents)} hint={`${num(s.memberships.count)} purchased in range`} />
              <Stat label="All paid sales" value={money(s.totalNetCents)} hint={s.otherPurchases.count ? `incl. ${money(s.otherPurchases.netCents)} retail / gift cards / other` : "Drop-ins, packs, intro offers, memberships"} />
            </div>
          )}
        </section>

        <section aria-labelledby="rev-counted" className="space-y-3">
          <h2 id="rev-counted" className="text-xl font-extrabold uppercase text-brand">Attendance by what members paid with (counted, not priced)</h2>
          {s.attendance.total === 0 ? (
            <EmptyState title="No verified attendance in this range">Counts appear once check-ins have synced.</EmptyState>
          ) : (
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Existing class-pack redemptions" value={num(s.attendance.classPack)} hint="Attended classes whose booking used a class pack. Credits bought earlier: not revenue in this range." />
              <Stat label="Unlimited attendance" value={num(s.attendance.unlimited)} hint="Attended classes booked on an unlimited membership." />
              <Stat label="Intro-offer / drop-in classes" value={`${num(s.attendance.introOffer)} / ${num(s.attendance.dropIn)}`} hint="Attended on an intro offer · attended as a paid drop-in" />
              <Stat label="All verified attendance" value={num(s.attendance.total)} hint={s.attendance.other ? `${num(s.attendance.other)} paid another way or unknown` : "Verified check-ins only"} />
            </div>
          )}
        </section>

        <section aria-labelledby="rev-costs" className="space-y-3">
          <h2 id="rev-costs" className="text-xl font-extrabold uppercase text-brand">Costs and exposure</h2>
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat label="Reward fulfillment cost" value={money(s.rewards.fulfillmentCostCents)} hint={`${num(s.rewards.redeemedCount)} rewards redeemed in range, at configured cost`} />
            <Stat label="Reward retail value" value={money(s.rewards.retailValueCents)} hint="Shelf price of the same items. Not a cost; never added to the figure on the left." />
            <Stat label="Communication cost" value={money(s.communication.costCents)} hint={`${num(s.communication.sent)} messages sent, all studios`} />
            <Stat label="Membership revenue exposed" value={money(s.membershipExposureAtRiskCents)} estimate hint="Monthly price of active unlimited members who are at risk, declining or inactive. Exposure, not a forecast." />
          </div>
        </section>

        <section aria-labelledby="rev-campaigns" className="space-y-3">
          <h2 id="rev-campaigns" className="text-xl font-extrabold uppercase text-brand">Campaign results</h2>
          {campaigns.length === 0 ? (
            <EmptyState title="No campaigns in this range">Campaign results appear once a campaign has been sent.</EmptyState>
          ) : (
            <ScrollRegion className={tableClass.wrap}>
              <table className="w-full min-w-[1180px] text-left text-[15px]">
                <caption className="sr-only">Per-campaign results separating direct, estimated and unattributed outcomes</caption>
                <thead>
                  <tr>{["Campaign", "Audience", "Direct bookings", "Estimated bookings", "Unattributed (holdout)", "Lift vs holdout", "Costs", "Cost per incremental booking", "Observed revenue"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr>
                </thead>
                <tbody>
                  {campaigns.map((c) => {
                    const r = c.results;
                    return (
                      <tr key={c.id}>
                        <td className={tableClass.td}>
                          <span className="font-semibold">{c.name}</span>
                          <div className="text-sm text-muted">{c.objective.replace(/_/g, " ")} · {c.status}</div>
                          <div className="max-w-xs text-sm text-muted">Conversion: {r.conversionDefinition.toLowerCase()}</div>
                        </td>
                        <td className={`${tableClass.td} tabular-nums`}>{num(r.sent)} sent<div className="text-sm text-muted">{num(r.treatment)} treated · {num(r.holdout)} holdout</div></td>
                        <td className={`${tableClass.td} tabular-nums`}><strong>{num(r.directBookings)}</strong><div className="text-sm text-muted">booked the promoted class after the message</div></td>
                        <td className={`${tableClass.td} tabular-nums`}><strong>{num(r.estimatedBookings)}</strong><div className="text-sm text-muted">other bookings by recipients; not claimed</div></td>
                        <td className={`${tableClass.td} tabular-nums`}><strong>{num(c.unattributed.bookings)}</strong><div className="text-sm text-muted">kept for comparison; never claimed</div></td>
                        <td className={`${tableClass.td} min-w-64`}><LiftCell row={c} /></td>
                        <td className={`${tableClass.td} tabular-nums`}>{money(r.costs.communicationCents + r.costs.rewardFulfillmentCents)}<div className="text-sm text-muted">{money(r.costs.communicationCents)} messages · {money(r.costs.rewardFulfillmentCents)} rewards</div></td>
                        <td className={`${tableClass.td} tabular-nums`}>
                          {r.costPerIncrementalBookingCents === null
                            ? <span className="text-muted" title="Needs a reliable holdout comparison with at least one incremental booking">Not computable</span>
                            : <><strong>{money(r.costPerIncrementalBookingCents)}</strong><div className="text-sm text-muted">{r.bookingLift.reliability === "significant" ? "measured against holdout" : "indicative only"}</div></>}
                        </td>
                        <td className={`${tableClass.td} tabular-nums`}>
                          {money(r.grossRevenueCents.direct + r.grossRevenueCents.estimated)}
                          <div className="text-sm text-muted">direct {money(r.grossRevenueCents.direct)} · estimated {money(r.grossRevenueCents.estimated)}</div>
                          <div className="text-sm text-muted">holdout {money(c.unattributed.revenueCents)} (not claimed)</div>
                          <div className="text-sm font-semibold text-warn">Correlation, not proven revenue</div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </ScrollRegion>
          )}
          <p className="text-sm text-muted">Direct = booked the exact class promoted, after receiving the message. Estimated = other bookings and purchases by recipients inside the attribution window. Unattributed = the same events for members deliberately held out. Click data is not available, so even “direct” is a strong timing link, not proof.</p>
        </section>

        <section aria-labelledby="rev-events" className="space-y-3">
          <h2 id="rev-events" className="text-xl font-extrabold uppercase text-brand">Revenue events linked to campaigns</h2>
          {s.recorded.length === 0 ? (
            <EmptyState title="No campaign-linked revenue events">They appear when attribution has matched purchases to campaign recipients.</EmptyState>
          ) : (
            <ScrollRegion className={tableClass.wrap}>
              <table className={tableClass.table}>
                <caption className="sr-only">Recorded revenue events by type and attribution</caption>
                <thead><tr>{["Event", "Attribution", "Events", "Amount"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                <tbody>
                  {s.recorded.map((r) => (
                    <tr key={`${r.eventType}:${r.attribution}`}>
                      <td className={tableClass.td}>{EVENT_LABEL[r.eventType] ?? r.eventType}</td>
                      <td className={tableClass.td}><Badge tone={ATTRIBUTION_TONE[r.attribution as keyof typeof ATTRIBUTION_TONE] ?? "neutral"}>{r.attribution}</Badge></td>
                      <td className={`${tableClass.td} tabular-nums`}>{num(r.count)}</td>
                      <td className={`${tableClass.td} tabular-nums`}>{money(r.cents)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}
        </section>
      </div>
    </>
  );
}
