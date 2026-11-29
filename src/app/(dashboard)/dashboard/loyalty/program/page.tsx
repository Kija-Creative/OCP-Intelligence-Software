import { staffContext } from "@/lib/context";
import { formatLocal } from "@/lib/time";
import { Badge, ButtonLink, Card, EmptyState, ErrorState, Notice, PageHeader, money, num, tableClass } from "@/components/shared/ui";
import { ProgramForm } from "@/components/loyalty/staff/program-form";
import { RewardRuleForm } from "@/components/loyalty/staff/reward-rule-form";
import { EndPromotionForm, PromotionForm } from "@/components/loyalty/staff/promotion-form";
import { REWARD_TYPES, REWARD_TYPE_LABELS, inOrder, listPromotions, listRewardRules, listSelectorOptions, loadProgramView, type PromotionPhase } from "@/modules/loyalty/admin";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Program settings" };

const PHASE: Record<PromotionPhase, { label: string; tone: "good" | "info" | "neutral" | "warn" }> = {
  running: { label: "Running", tone: "good" }, scheduled: { label: "Scheduled", tone: "info" }, window_closed: { label: "Window closed (still active)", tone: "warn" },
  ended: { label: "Ended", tone: "neutral" }, canceled: { label: "Canceled", tone: "neutral" }, draft: { label: "Draft", tone: "warn" },
};

export default async function ProgramAdminPage() {
  const ctx = await staffContext("rewards.manage");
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
      const [program, rules, promotions, opts] = await inOrder([
        () => loadProgramView(tx, ctx.org.id), () => listRewardRules(tx, ctx.org.id), () => listPromotions(tx, { organizationId: ctx.org.id, now: ctx.now }), () => listSelectorOptions(tx, ctx.org.id),
      ]);
      return { program, rules, promotions, opts };
    });
  }

  const back = <ButtonLink href="/dashboard/loyalty" variant="secondary">Back to loyalty</ButtonLink>;
  if (!data) return (<><PageHeader title="Program settings" actions={back} /><ErrorState title="Program settings could not load">Please refresh the page.</ErrorState></>);
  if (!data.program) return (<><PageHeader title="Program settings" actions={back} /><EmptyState title="No active loyalty program">An active program must exist before it can be edited.</EmptyState></>);
  const { program, rules, promotions, opts } = data;
  const rewardTypes = REWARD_TYPES.map((t) => ({ value: t, label: REWARD_TYPE_LABELS[t] }));
  const today = ctx.now.toISOString().slice(0, 10);
  const live = promotions.filter((p) => p.status === "active");
  const past = promotions.filter((p) => p.status !== "active");

  return (
    <>
      <PageHeader title="Program settings" subtitle="Every change is recorded in the audit log under your name." actions={back} />
      <div className="space-y-8">
        <Notice tone="info" title="What changes apply to">
          Edits apply going forward. Rewards already issued keep the cost, retail value and expiry they were issued with, and stamps already awarded are never rewritten.
        </Notice>

        <Card title="Program">
          <ProgramForm program={program} studios={opts.studios} classTypes={opts.classTypes} today={today} />
        </Card>

        <div id="rules" className="scroll-mt-4">
          <Card title="Reward rules">
            <div className="space-y-3">
              {rules.length === 0 && <EmptyState title="No reward rules">Add a reward below so members have something to earn.</EmptyState>}
              {rules.map((r) => (
                <details key={r.id} className="rounded-xl border border-line">
                  <summary className="flex min-h-12 cursor-pointer flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2">
                    <span className="font-bold">{r.name}</span>
                    <span className="text-muted">at stamp {r.milestoneStamps} · cost {money(r.fulfillmentCostCents)} · retail {money(r.retailValueCents)}</span>
                    <Badge tone={r.isActive ? "good" : "neutral"}>{r.isActive ? "Active" : "Inactive"}</Badge>
                    <span className="text-sm text-muted">{num(r.issuedCount)} issued</span>
                  </summary>
                  <div className="border-t border-line p-4">
                    <RewardRuleForm prefix={`rule-${r.id}`} rule={r} studios={opts.studios} cycleLength={program.cycleLength} rewardTypes={rewardTypes} />
                  </div>
                </details>
              ))}
              <details className="rounded-xl border-2 border-dashed border-line">
                <summary className="flex min-h-12 cursor-pointer items-center px-4 py-2 font-bold text-brand">Add a reward</summary>
                <div className="border-t border-line p-4">
                  <RewardRuleForm prefix="rule-new" studios={opts.studios} cycleLength={program.cycleLength} rewardTypes={rewardTypes} />
                </div>
              </details>
            </div>
          </Card>
        </div>

        <div id="promotions" className="scroll-mt-4 space-y-6">
          <Card title="New double-stamp promotion">
            <PromotionForm studios={opts.studios} classTypes={opts.classTypes} maxMultiplier={program.maxStampMultiplier} tz={tz} />
          </Card>

          <Card title="Active promotions" padded={false}>
            {live.length === 0 ? (
              <div className="p-5"><EmptyState title="No active promotions">Create one above. It applies to bookings made inside its window.</EmptyState></div>
            ) : (
              <ScrollRegion className={`${tableClass.wrap} border-0`}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Active promotions</caption>
                  <thead><tr>{["Promotion", "State", "Window", "Multiplier", "Enrolled", "Bonus stamps issued", ""].map((h, i) => <th key={i} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {live.map((p) => (
                      <tr key={p.id}>
                        <td className={tableClass.td}><span className="font-semibold">{p.name}</span></td>
                        <td className={tableClass.td}><Badge tone={PHASE[p.phase].tone}>{PHASE[p.phase].label}</Badge></td>
                        <td className={tableClass.td}>{day(p.startsAt)} to {day(p.endsAt)}</td>
                        <td className={`${tableClass.td} font-bold tabular-nums`}>x{p.multiplier}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{num(p.enrollments)}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{num(p.bonusStampsIssued)}</td>
                        <td className={tableClass.td}><EndPromotionForm promotionId={p.id} name={p.name} notStarted={p.startsAt > ctx.now} /></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
            <p className="px-5 pb-4 pt-2 text-sm text-muted">Ending a promotion only stops <strong>new</strong> enrolments. Members who already booked keep their terms and still earn the bonus.</p>
          </Card>

          {past.length > 0 && (
            <Card title="Ended and canceled promotions" padded={false}>
              <ScrollRegion className={`${tableClass.wrap} border-0`}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Ended and canceled promotions</caption>
                  <thead><tr>{["Promotion", "State", "Window", "Multiplier", "Enrolled", "Bonus stamps issued"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {past.map((p) => (
                      <tr key={p.id}>
                        <td className={tableClass.td}>{p.name}</td>
                        <td className={tableClass.td}><Badge tone={PHASE[p.phase].tone}>{PHASE[p.phase].label}</Badge>{p.endedAt && <div className="text-sm text-muted">{day(p.endedAt)}</div>}</td>
                        <td className={tableClass.td}>{day(p.startsAt)} to {day(p.endsAt)}</td>
                        <td className={`${tableClass.td} tabular-nums`}>x{p.multiplier}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{num(p.enrollments)}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{num(p.bonusStampsIssued)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            </Card>
          )}
        </div>
      </div>
    </>
  );
}
