import type { ReactNode } from "react";
import { Badge, Card, EmptyState, Notice, Stat, money, num, pct, tableClass } from "@/components/shared/ui";
import { formatLocal } from "@/lib/time";
import type { ManagementData } from "@/app/(dashboard)/dashboard/reports/management";
import type { ReportPeriod } from "@/modules/reporting/exports";
import { ScrollRegion } from "@/components/shared/scroll-region";

const RISK = [["at_risk", "At risk", "bad"], ["declining", "Declining", "warn"], ["inactive", "Inactive", "neutral"], ["healthy", "Healthy", "good"], ["insufficient_history", "Insufficient history", "neutral"]] as const;
const LIFT_LABEL = { significant: "Distinguishable from holdout", not_significant: "No confirmed effect", insufficient_sample: "Insufficient sample", no_holdout: "No holdout: observational" } as const;
const pp = (x: number) => `${x >= 0 ? "+" : ""}${(x * 100).toFixed(1)} pp`;

function Section({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="space-y-3 print:break-inside-avoid">
      <h2 id={id} className="text-xl font-extrabold uppercase text-brand">{title}</h2>
      {children}
    </section>
  );
}

/** Printable management summary (weekly or monthly). Server component; the Print button lives in the page toolbar. */
export function ManagementReport({ kind, period, data, orgName, tz, generatedAt, demo, studioScoped }: {
  kind: "Weekly" | "Monthly"; period: ReportPeriod; data: ManagementData; orgName: string; tz: string; generatedAt: Date; demo: boolean; studioScoped: boolean;
}) {
  const { overview: m, campaigns } = data;
  const o = m.occupancy;
  const l = m.loyalty;
  const riskTotal = RISK.reduce((s, [k]) => s + m.risk[k], 0);
  return (
    <article className="space-y-8" aria-label={`${kind} management report`}>
      <header className="space-y-1 border-b border-line pb-4">
        <p className="text-sm font-semibold uppercase tracking-[0.2em] text-muted">{orgName}</p>
        <h1 className="text-3xl font-extrabold uppercase tracking-tight text-brand sm:text-4xl">{kind} management report</h1>
        <p className="text-lg font-semibold">{period.startDate} to {period.endDate}{period.partial && <span className="font-normal text-muted"> · period to date</span>}</p>
        <p className="text-sm text-muted">Generated {formatLocal(generatedAt, tz, { year: "numeric" })} ({tz}).{studioScoped ? " Limited to your studios." : " All studios."}{" "}
          {demo && <Badge tone="warn" title="All members, classes and figures are synthetic">DEMONSTRATION DATA</Badge>}</p>
      </header>

      <Section id="mr-occ" title="Occupancy">
        {o.totalClasses === 0 ? (
          <EmptyState title="No classes in this period">Classes appear once the booking system has synced.</EmptyState>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <Stat label="Classes held" value={num(o.completedClasses)} hint={`${num(o.upcomingClasses)} still to come · ${num(o.canceledClasses)} canceled (excluded)`} />
            <Stat label="Reserved occupancy" value={pct(o.reservedOccupancy)} hint="Confirmed reservations ÷ bookable spots" />
            <Stat label="Attended occupancy" value={pct(o.attendedOccupancy)} hint="Verified check-ins ÷ bookable spots, held classes" />
            <Stat label="No-show / cancellation" value={`${pct(o.noShowRate, 1)} / ${pct(o.cancellationRate, 1)}`} hint="No-shows ÷ (check-ins + no-shows) · canceled ÷ (confirmed + canceled)" />
          </div>
        )}
      </Section>

      <Section id="mr-ret" title="Retention">
        {riskTotal === 0 ? (
          <EmptyState title="Risk not evaluated yet">Run the “evaluate member risk” job from Automations.</EmptyState>
        ) : (
          <div className="grid gap-4 lg:grid-cols-3">
            <Card title="Member risk (now)" className="lg:col-span-2 print:break-inside-avoid">
              <table className="w-full text-left text-[15px]">
                <caption className="sr-only">Members by risk class</caption>
                <thead><tr><th scope="col" className="pb-2 text-sm font-bold uppercase tracking-wide text-muted">Class</th><th scope="col" className="pb-2 text-right text-sm font-bold uppercase tracking-wide text-muted">Members</th><th scope="col" className="pb-2 text-right text-sm font-bold uppercase tracking-wide text-muted">Share</th></tr></thead>
                <tbody>
                  {RISK.map(([k, label, tone]) => (
                    <tr key={k}><td className="py-1"><Badge tone={tone}>{label}</Badge></td><td className="py-1 text-right font-bold tabular-nums">{num(m.risk[k])}</td><td className="py-1 text-right tabular-nums text-muted">{pct(m.risk[k] / riskTotal)}</td></tr>
                  ))}
                </tbody>
              </table>
              <p className="mt-2 text-sm text-muted">Latest evaluation {m.risk.evaluatedOn}; it reflects now, not only this period. An explainable heuristic, not a validated churn prediction.</p>
            </Card>
            <Stat label="Membership revenue exposed" value={money(m.revenue.membershipExposureAtRiskCents)} estimate hint="Monthly price of active unlimited members who are at risk, declining or inactive. Exposure, not a forecast." />
          </div>
        )}
      </Section>

      <Section id="mr-loy" title="Loyalty">
        <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
          <Stat label="Active loyalty members" value={num(l.activeMembers)} hint={`${num(l.enrolledInRange)} joined in this period`} />
          <Stat label="Stamps earned" value={num(l.stampsEarned + l.bonusStamps)} hint={`${num(l.stampsEarned)} from classes · ${num(l.bonusStamps)} promotion bonus`} />
          <Stat label="Rewards issued / redeemed" value={`${num(l.rewardsIssued)} / ${num(l.rewardsRedeemed)}`} hint="In this period" />
          <Stat label="Outstanding reward liability" value={money(l.liabilityCents)} hint={`${num(l.outstandingRewards)} unredeemed rewards at fulfillment cost, as of now`} />
        </div>
      </Section>

      <Section id="mr-rew" title="Rewards">
        <div className="grid gap-4 sm:grid-cols-2">
          <Stat label="Redeemed: fulfillment cost" value={money(l.redeemedFulfillmentCents)} hint="What the redeemed rewards cost the studio" />
          <Stat label="Redeemed: retail value" value={money(l.redeemedRetailCents)} hint="Shelf price of the same items. Reported separately; not a cost." />
        </div>
      </Section>

      <Section id="mr-camp" title="Campaigns">
        <div className="grid gap-4 sm:grid-cols-3">
          <Stat label="Messages sent" value={num(m.campaigns.sent)} hint={`${money(m.campaigns.communicationCostCents)} delivery cost`} />
          <Stat label="Direct campaign bookings" value={num(m.campaigns.directBookings)} hint="Booked the promoted class after the message. Not proof of cause." />
          <Stat label="Running / awaiting approval" value={`${num(m.campaigns.running)} / ${num(m.campaigns.pendingApproval)}`} hint="Right now" />
        </div>
        {campaigns.length === 0 ? (
          <EmptyState title="No campaigns in this period">Campaign results appear once a campaign has been sent.</EmptyState>
        ) : (
          <ScrollRegion className={tableClass.wrap}>
            <table className="w-full min-w-[720px] text-left text-[15px]">
              <caption className="sr-only">Campaign results with lift reliability</caption>
              <thead><tr>{["Campaign", "Sent", "Direct bookings", "Lift vs holdout", "Costs", "Cost per incremental booking"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
              <tbody>
                {campaigns.map((c) => (
                  <tr key={c.id}>
                    <td className={tableClass.td}><span className="font-semibold">{c.name}</span><div className="text-sm text-muted">{c.objective.replace(/_/g, " ")} · {c.status}</div></td>
                    <td className={`${tableClass.td} tabular-nums`}>{num(c.results.sent)}</td>
                    <td className={`${tableClass.td} tabular-nums`}>{num(c.results.directBookings)}</td>
                    <td className={tableClass.td}>
                      <Badge tone={c.results.bookingLift.reliability === "significant" ? "good" : c.results.bookingLift.reliability === "not_significant" ? "neutral" : "warn"}>{LIFT_LABEL[c.results.bookingLift.reliability]}</Badge>
                      {c.results.bookingLift.reliability !== "no_holdout" && <div className="text-sm tabular-nums text-muted">{pp(c.results.bookingLift.lift)}</div>}
                    </td>
                    <td className={`${tableClass.td} tabular-nums`}>{money(c.results.costs.communicationCents + c.results.costs.rewardFulfillmentCents)}</td>
                    <td className={`${tableClass.td} tabular-nums`}>{c.results.costPerIncrementalBookingCents === null ? <span className="text-muted">Not computable</span> : money(c.results.costPerIncrementalBookingCents)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        )}
        <Notice tone="info" title="Reading campaign figures">Bookings after a message are correlations. Only a lift measured against a randomised holdout estimates impact, and its reliability is shown. Revenue is never attributed to a campaign in this summary.</Notice>
      </Section>

      <Section id="mr-sales" title="Paid sales">
        {m.revenue.byKind.length === 0 ? (
          <EmptyState title="No purchases in this period">Paid sales appear once purchase records have synced.</EmptyState>
        ) : (
          <ScrollRegion className={tableClass.wrap}>
            <table className={tableClass.table}>
              <caption className="sr-only">Paid sales by kind, net of refunds</caption>
              <thead><tr>{["Kind", "Sales", "Net of refunds"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
              <tbody>
                {m.revenue.byKind.map((k) => (
                  <tr key={k.kind}><td className={tableClass.td}>{k.kind.replace(/_/g, " ")}</td><td className={`${tableClass.td} tabular-nums`}>{num(k.count)}</td><td className={`${tableClass.td} tabular-nums`}>{money(k.cents)}</td></tr>
                ))}
                <tr><td className={`${tableClass.td} font-bold`}>Total</td><td className={`${tableClass.td} tabular-nums`}>{num(m.revenue.byKind.reduce((s, k) => s + k.count, 0))}</td><td className={`${tableClass.td} font-bold tabular-nums`}>{money(m.revenue.purchasesCents)}</td></tr>
              </tbody>
            </table>
          </ScrollRegion>
        )}
      </Section>
    </article>
  );
}
