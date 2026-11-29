import { parseRange, staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { formatLocal } from "@/lib/time";
import { Badge, ButtonLink, Card, EmptyState, ErrorState, Meter, Notice, PageHeader, Stat, money, num, pct, tableClass } from "@/components/shared/ui";
import { RangeForm } from "@/components/loyalty/staff/range-form";
import { StampsChart } from "@/components/loyalty/staff/stamps-chart";
import { REWARD_TYPE_LABELS, inOrder, listSelectorOptions, type PromotionPhase } from "@/modules/loyalty/admin";
import { loyaltyOverview } from "@/modules/reporting/loyalty";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Loyalty" };

const PHASE: Record<PromotionPhase, { label: string; tone: "good" | "info" | "neutral" | "warn" }> = {
  running: { label: "Running", tone: "good" }, scheduled: { label: "Scheduled", tone: "info" }, window_closed: { label: "Window closed", tone: "neutral" },
  ended: { label: "Ended", tone: "neutral" }, canceled: { label: "Canceled", tone: "neutral" }, draft: { label: "Draft", tone: "warn" },
};
const typeLabel = (t: string) => REWARD_TYPE_LABELS[t as keyof typeof REWARD_TYPE_LABELS] ?? t;
const shortWeek = (iso: string) => new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", timeZone: "UTC" }).format(new Date(`${iso}T12:00:00Z`));

export default async function LoyaltyPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const sp = await searchParams;
  const range = parseRange(sp.range, ctx.now);
  const canManage = hasPermission(ctx.session.role, "rewards.manage");
  const tz = ctx.org.tz;
  const day = (d: Date) => formatLocal(d, tz, { weekday: undefined, hour: undefined, minute: undefined, year: "numeric" });

  let data: Awaited<ReturnType<typeof load>> | null = null;
  try {
    data = await load();
  } catch {
    data = null;
  }
  async function load() {
    return ctx.run(async (tx) => {
      const [o, opts] = await inOrder([
        () => loyaltyOverview(tx, { organizationId: ctx.org.id, from: range.from, to: range.to, now: ctx.now, tz }),
        () => listSelectorOptions(tx, ctx.org.id),
      ]);
      return { o, opts };
    });
  }

  const actions = (
    <>
      <ButtonLink href="/dashboard/rewards" variant="secondary">Rewards desk</ButtonLink>
      {canManage && <ButtonLink href="/dashboard/loyalty/program" variant="accent">Edit program</ButtonLink>}
    </>
  );

  if (!data) return (<><PageHeader title="Loyalty" actions={actions} /><ErrorState title="Loyalty figures could not load">Please refresh the page.</ErrorState></>);
  const { o, opts } = data;
  const studioName = new Map(opts.studios.map((s) => [s.id, s.name] as const));
  const typeName = new Map(opts.classTypes.map((s) => [s.id, s.name] as const));
  const e = o.program?.eligibility ?? {};
  const restrictions = [
    e.membership_types?.length ? `Membership: ${e.membership_types.map((t) => t.replace("_", " ")).join(", ")}` : null,
    e.class_type_ids?.length ? `Class types: ${e.class_type_ids.map((i) => typeName.get(i) ?? "unknown").join(", ")}` : null,
    e.location_ids?.length ? `Studios: ${e.location_ids.map((i) => studioName.get(i) ?? "unknown").join(", ")}` : null,
    e.booking_channels?.length ? `Booking channels: ${e.booking_channels.join(", ")}` : null,
  ].filter((x): x is string => x !== null);
  const f = o.funnel;
  const chart = o.stampsWeekly.map((w) => ({ ...w, label: shortWeek(w.weekStart) }));

  return (
    <>
      <PageHeader title="Loyalty" subtitle={`${range.label} · stamps are earned only by verified check-ins. Every figure comes from your records.`} actions={actions} />
      <RangeForm range={range.days} />

      {!o.program ? (
        <EmptyState title="No active loyalty program" action={canManage ? <ButtonLink href="/dashboard/loyalty/program">Open program settings</ButtonLink> : undefined}>
          Members cannot earn stamps until a program is active.
        </EmptyState>
      ) : (
        <div className="space-y-8">
          <Card title="Program">
            <div className="grid gap-x-8 gap-y-2 sm:grid-cols-2 lg:grid-cols-3">
              <p><span className="font-semibold">Name:</span> {o.program.name}</p>
              <p><span className="font-semibold">Card length:</span> {o.program.cycleLength} stamps, then a new card starts</p>
              <p><span className="font-semibold">Stamps per verified class:</span> {o.program.stampsPerClass}</p>
              <p><span className="font-semibold">Promotion ceiling:</span> up to x{o.program.maxStampMultiplier} (promotions never stack)</p>
              <p><span className="font-semibold">Historical credit:</span>{" "}
                {o.program.historicalCreditEnabled
                  ? <Badge tone="warn" title="Administrator-approved retroactive award">ON since {o.program.historicalCreditCutoff}</Badge>
                  : <Badge>Off: stamps accrue from enrolment</Badge>}
              </p>
              <p><span className="font-semibold">Who earns:</span> {restrictions.length ? restrictions.join(" · ") : "Every enrolled member, every studio and class type"}</p>
            </div>
          </Card>

          <section aria-labelledby="loy-stats" className="space-y-3">
            <h2 id="loy-stats" className="sr-only">Key figures</h2>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Enrolled accounts" value={num(o.accounts.total)} hint={`${num(o.accounts.active)} active · ${num(o.accounts.suspended)} suspended · ${num(o.accounts.closed)} closed · ${num(o.accounts.enrolledInRange)} joined in range`} />
              <Stat label="Stamps awarded" value={num(o.stampTotals.earned + o.stampTotals.bonus)} hint={`${num(o.stampTotals.earned)} from classes · ${num(o.stampTotals.bonus)} promotion bonus${o.stampTotals.adjustments ? ` · ${o.stampTotals.adjustments > 0 ? "+" : ""}${o.stampTotals.adjustments} staff adjustments` : ""}`} />
              <Stat label="Rewards issued / redeemed" value={`${num(f.issued)} / ${num(o.redeemedInRange.count)}`} hint="Issued in range · redeemed in range" />
              <Stat label="Outstanding liability" value={money(o.liability.costCents)} hint={`${num(o.liability.outstandingCount)} unredeemed, unexpired rewards at fulfillment cost. Retail value of the same rewards: ${money(o.liability.retailCents)} (not a cost).`} />
            </div>
          </section>

          <Card title="Stamps awarded per week">
            {chart.length === 0 || o.stampTotals.earned + o.stampTotals.bonus === 0 ? (
              <EmptyState title="No stamps in this range">Stamps appear once enrolled members attend classes and check-ins are verified.</EmptyState>
            ) : <StampsChart data={chart} />}
            <p className="mt-2 text-sm text-muted">Each stamp is counted in the week of the class it was earned in.</p>
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="Rewards funnel (issued in range)">
              {f.issued === 0 ? (
                <EmptyState title="No rewards issued in this range">Rewards are issued automatically when a member reaches a milestone.</EmptyState>
              ) : (
                <div className="space-y-3">
                  {([["Issued", f.issued, "brand"], ["Redeemed", f.redeemed, "brand"], ["Still available", f.available, "accent"], ["Expired", f.expired, "bad"], ["Voided", f.voided, "bad"]] as const).map(([label, n, tone]) => (
                    <div key={label} className="grid grid-cols-[8.5rem_1fr_5.5rem] items-center gap-3">
                      <span className="font-semibold">{label}</span>
                      <Meter value={n} max={f.issued} label={`${label}: ${n} of ${f.issued}`} tone={tone} />
                      <span className="text-right tabular-nums"><strong>{num(n)}</strong> <span className="text-muted">{pct(f.issued ? n / f.issued : 0)}</span></span>
                    </div>
                  ))}
                  <p className="text-sm text-muted">Status of the rewards issued in this range, as of now. Redeemed in range at fulfillment cost {money(o.redeemedInRange.fulfillmentCostCents)}; retail value of those items {money(o.redeemedInRange.retailValueCents)} (reported separately).</p>
                </div>
              )}
            </Card>

            <Card title="Recent staff adjustments" padded={false}>
              {o.adjustments.length === 0 ? (
                <div className="p-5"><EmptyState title="No adjustments">Manual stamp corrections made by staff appear here, with the reason.</EmptyState></div>
              ) : (
                <ScrollRegion className={`${tableClass.wrap} border-0`}>
                  <table className={tableClass.table}>
                    <caption className="sr-only">Most recent manual stamp adjustments</caption>
                    <thead><tr>{["When", "Member", "Stamps", "By", "Reason"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                    <tbody>
                      {o.adjustments.map((a) => (
                        <tr key={a.id}>
                          <td className={tableClass.td}>{formatLocal(a.at, tz)}</td>
                          <td className={tableClass.td}>{a.memberFirstName}</td>
                          <td className={`${tableClass.td} font-bold tabular-nums`}>{a.delta > 0 ? `+${a.delta}` : a.delta}</td>
                          <td className={tableClass.td}>{a.staffName}</td>
                          <td className={tableClass.td}>{a.reason}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollRegion>
              )}
            </Card>
          </div>

          <Card title="Reward rules" padded={false} action={canManage ? <ButtonLink href="/dashboard/loyalty/program#rules" variant="secondary">Edit</ButtonLink> : undefined}>
            {o.rules.length === 0 ? (
              <div className="p-5"><EmptyState title="No reward rules">Add a reward rule so members have something to earn.</EmptyState></div>
            ) : (
              <ScrollRegion className={`${tableClass.wrap} border-0`}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Reward rules with fulfillment cost and retail value shown separately</caption>
                  <thead><tr>{["Reward", "At stamp", "Cost to studio", "Retail value", "Expires", "Stock", "Valid at", "Issued / redeemed", "State"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {o.rules.map((r) => (
                      <tr key={r.id}>
                        <td className={tableClass.td}><span className="font-semibold">{r.name}</span><div className="text-sm text-muted">{typeLabel(r.rewardType)}{r.requiresStaffFulfillment ? " · staff grants in Arketa" : ""}</div></td>
                        <td className={`${tableClass.td} tabular-nums`}>{r.milestoneStamps}{r.repeatEachCycle ? " (each card)" : " (first card only)"}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{money(r.fulfillmentCostCents)}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{money(r.retailValueCents)}</td>
                        <td className={tableClass.td}>{r.expirationDays ? `${r.expirationDays} days` : "Never"}</td>
                        <td className={tableClass.td}>{r.inventoryRemaining === null ? "Unlimited" : num(r.inventoryRemaining)}</td>
                        <td className={tableClass.td}>{r.applicableLocationIds ? r.applicableLocationIds.map((i) => studioName.get(i) ?? "other studio").join(", ") : "Every studio"}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{num(r.issuedCount)} / {num(r.redeemedCount)}</td>
                        <td className={tableClass.td}><Badge tone={r.isActive ? "good" : "neutral"}>{r.isActive ? "Active" : "Inactive"}</Badge></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
            <p className="px-5 pb-4 pt-2 text-sm text-muted">Cost to studio is what it costs to fulfil the reward; retail value is the shelf price and is never counted as a cost or added to liability.</p>
          </Card>

          <Card title="Promotions" padded={false} action={canManage ? <ButtonLink href="/dashboard/loyalty/program#promotions" variant="secondary">Manage</ButtonLink> : undefined}>
            {o.promotions.length === 0 ? (
              <div className="p-5"><EmptyState title="No promotions yet">Double-stamp promotions are created in program settings and always carry published terms.</EmptyState></div>
            ) : (
              <ScrollRegion className={`${tableClass.wrap} border-0`}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Double-stamp promotions with enrolments and bonus stamps issued</caption>
                  <thead><tr>{["Promotion", "State", "Window", "Multiplier", "Caps (member / total)", "Enrolled bookings", "Bonus stamps issued"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {o.promotions.map((p) => (
                      <tr key={p.id}>
                        <td className={tableClass.td}>
                          <span className="font-semibold">{p.name}</span>
                          <details className="text-sm"><summary className="cursor-pointer text-brand underline">Published terms</summary><p className="mt-1 max-w-sm text-muted">{p.terms}</p></details>
                        </td>
                        <td className={tableClass.td}><Badge tone={PHASE[p.phase].tone}>{PHASE[p.phase].label}</Badge>{p.endedAt && <div className="text-sm text-muted">{day(p.endedAt)}</div>}</td>
                        <td className={tableClass.td}>{day(p.startsAt)} to {day(p.endsAt)}</td>
                        <td className={`${tableClass.td} font-bold tabular-nums`}>x{p.multiplier}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{p.maxBonusPerMember ?? "none"} / {p.maxBonusTotal ?? "none"}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{num(p.enrollments)} <span className="text-muted">({num(p.enrolledMembers)} members)</span></td>
                        <td className={`${tableClass.td} font-bold tabular-nums`}>{num(p.bonusStampsIssued)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
          </Card>

          <Notice tone="info" title="How to read this page">
            Stamps come only from verified check-ins. Liability is the configured fulfillment cost of rewards issued but not yet redeemed or expired; retail value is shown separately and is not a cost.
          </Notice>
        </div>
      )}
    </>
  );
}
