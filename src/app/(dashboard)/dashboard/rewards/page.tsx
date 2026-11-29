import Link from "next/link";
import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { formatLocal } from "@/lib/time";
import { Badge, ButtonLink, Card, EmptyState, ErrorState, Notice, PageHeader, money, num, tableClass } from "@/components/shared/ui";
import { RedeemDesk } from "@/components/loyalty/staff/redeem-desk";
import { TaskDoneForm } from "@/components/loyalty/staff/task-done-form";
import { ScrollRegion } from "@/components/shared/scroll-region";
import {
  ISSUED_STATUS_FILTERS, REWARD_TYPE_LABELS, inOrder, listIssuedRewards, listOpenFulfillmentTasks, listRecentRedemptions, listSelectorOptions,
  type IssuedStatusFilter,
} from "@/modules/loyalty/admin";

export const metadata = { title: "Rewards desk" };

const TONE = { available: "good", redeemed: "neutral", expired: "warn", voided: "bad" } as const;
const typeLabel = (t: string) => REWARD_TYPE_LABELS[t as keyof typeof REWARD_TYPE_LABELS] ?? t;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function RewardsDeskPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("rewards.redeem");
  const sp = await searchParams;
  const rawStatus = first(sp.status);
  const status = ISSUED_STATUS_FILTERS.find((s) => s === rawStatus) as IssuedStatusFilter | undefined;
  const page = Math.max(1, Math.floor(Number(first(sp.page))) || 1);
  const tz = ctx.org.tz;
  const day = (d: Date) => formatLocal(d, tz, { weekday: undefined, hour: undefined, minute: undefined });
  const when = (d: Date) => formatLocal(d, tz);

  let data: Awaited<ReturnType<typeof load>> | null = null;
  try {
    data = await load();
  } catch {
    data = null;
  }
  async function load() {
    return ctx.run(async (tx) => {
      const opts = await listSelectorOptions(tx, ctx.org.id);
      const studios = opts.studios.filter((s) => !ctx.locationScope || ctx.locationScope.includes(s.id));
      const [tasks, recent, issued] = await inOrder([
        () => listOpenFulfillmentTasks(tx, { organizationId: ctx.org.id, locationIds: ctx.locationScope, limit: 25 }),
        () => listRecentRedemptions(tx, { organizationId: ctx.org.id, locationIds: ctx.locationScope, limit: 10 }),
        () => listIssuedRewards(tx, { organizationId: ctx.org.id, status, page, pageSize: 25, now: ctx.now }),
      ]);
      return { studios, tasks, recent, issued };
    });
  }

  const canSeeLoyalty = hasPermission(ctx.session.role, "reports.view");
  return (
    <>
      <PageHeader
        title="Rewards desk"
        subtitle="Redeem a member's reward: scan the QR code or type the short code, check the details, then redeem."
        actions={canSeeLoyalty ? <ButtonLink href="/dashboard/loyalty" variant="secondary">Loyalty program</ButtonLink> : undefined}
      />

      {!data ? (
        <ErrorState title="The rewards desk could not load">Please refresh the page. Redemption needs a working database connection.</ErrorState>
      ) : (
        <div className="space-y-8">
          {data.studios.length === 0 && (
            <Notice tone="warn" title="No studio assigned">Your account has no active studio, so you cannot redeem rewards. Ask an administrator to assign one.</Notice>
          )}
          <div className="grid items-start gap-6 xl:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
            <Card title="Redeem a reward"><RedeemDesk studios={data.studios} /></Card>

            <div id="tasks">
              <Card title={`Open fulfillment tasks (${num(data.tasks.length)})`}>
                {data.tasks.length === 0 ? (
                  <EmptyState title="Nothing waiting">Class and pass rewards create a task here. Grant the credit in Arketa, then mark the task done.</EmptyState>
                ) : (
                  // Bounded, labelled scroll region (keyboard focusable): dozens of open tasks must not push the redeem form around.
                  <ul className="max-h-[34rem] space-y-4 overflow-y-auto pr-1" tabIndex={0} aria-label="Open fulfillment tasks">
                    <li><Notice tone="warn" title="Not delivered automatically">These credits have NOT been granted yet. Staff must grant each one in Arketa, then press “Mark done”.</Notice></li>
                    {data.tasks.map((t) => (
                      <li key={t.id} className="space-y-2 rounded-xl border border-line p-4">
                        <p className="font-bold">{t.reward} <span className="font-normal text-muted">for {t.memberFirstName}</span></p>
                        <p className="text-sm text-muted">{t.studio ?? "Studio unknown"}{t.redeemedAt ? ` · redeemed ${when(t.redeemedAt)}` : ""}</p>
                        <p className="text-[15px]">{t.instructions}</p>
                        <TaskDoneForm taskId={t.id} label="Mark done" />
                      </li>
                    ))}
                  </ul>
                )}
              </Card>
            </div>
          </div>

          <Card title="Recent redemptions" padded={false}>
            {data.recent.length === 0 ? (
              <div className="p-5"><EmptyState title="No redemptions yet">Redemptions you and your colleagues record will appear here.</EmptyState></div>
            ) : (
              <ScrollRegion className={`${tableClass.wrap} border-0`}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Most recent reward redemptions</caption>
                  <thead><tr>{["When", "Member", "Reward", "Studio", "By", "Method", "Cost to studio", "Staff task"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {data.recent.map((r) => (
                      <tr key={r.id}>
                        <td className={tableClass.td}>{when(r.redeemedAt)}</td>
                        <td className={tableClass.td}>{r.memberFirstName}</td>
                        <td className={tableClass.td}>{r.reward}<div className="text-sm text-muted">{typeLabel(r.rewardType)}</div></td>
                        <td className={tableClass.td}>{r.studio}</td>
                        <td className={tableClass.td}>{r.staffName}</td>
                        <td className={tableClass.td}>{r.method === "qr" ? "QR code" : r.method === "code" ? "Short code" : "Manual"}</td>
                        <td className={`${tableClass.td} tabular-nums`}>{money(r.fulfillmentCostCents)}</td>
                        <td className={tableClass.td}>{r.taskStatus === null ? "–" : <Badge tone={r.taskStatus === "done" ? "good" : r.taskStatus === "open" ? "warn" : "neutral"}>{r.taskStatus}</Badge>}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
          </Card>

          <Card title="Issued rewards" padded={false}
            action={<nav aria-label="Filter by status" className="flex flex-wrap gap-2">
              {[undefined, ...ISSUED_STATUS_FILTERS].map((s) => (
                <Link key={s ?? "all"} href={s ? `/dashboard/rewards?status=${s}` : "/dashboard/rewards"} aria-current={status === s ? "page" : undefined}
                  className={`rounded-full px-3 py-1 text-sm font-semibold ${status === s ? "bg-brand text-white" : "border border-line bg-card text-brand hover:bg-[#efece4]"}`}>
                  {s ? s[0].toUpperCase() + s.slice(1) : "All"}
                </Link>
              ))}
            </nav>}>
            {data.issued.rows.length === 0 ? (
              <div className="p-5"><EmptyState title={status ? `No ${status} rewards` : "No rewards issued yet"}>Rewards are issued automatically when a member reaches a milestone.</EmptyState></div>
            ) : (
              <>
                <ScrollRegion className={`${tableClass.wrap} border-0`}>
                  <table className={tableClass.table}>
                    <caption className="sr-only">Issued rewards{status ? `, ${status} only` : ""}, newest first</caption>
                    <thead><tr>{["Member", "Reward", "Status", "Issued", "Expires", "Redeemed"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                    <tbody>
                      {data.issued.rows.map((r) => (
                        <tr key={r.id}>
                          <td className={tableClass.td}>{r.memberFirstName}</td>
                          <td className={tableClass.td}>{r.reward}<div className="text-sm text-muted">{typeLabel(r.rewardType)}{r.staffFulfilment ? " · staff grants in Arketa" : ""}</div></td>
                          <td className={tableClass.td}><Badge tone={TONE[r.status]}>{r.status}</Badge></td>
                          <td className={tableClass.td}>{day(r.issuedAt)}</td>
                          <td className={tableClass.td}>{r.expiresAt ? day(r.expiresAt) : "Never"}</td>
                          <td className={tableClass.td}>{r.redeemedAt ? `${day(r.redeemedAt)}${r.studio ? ` · ${r.studio}` : ""}` : "–"}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </ScrollRegion>
                <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line px-5 py-3 text-[15px]">
                  <p>{num(data.issued.total)} reward{data.issued.total === 1 ? "" : "s"} · page {data.issued.page} of {data.issued.pages}</p>
                  <div className="flex gap-2">
                    {data.issued.page > 1 && <ButtonLink variant="secondary" href={`/dashboard/rewards?${status ? `status=${status}&` : ""}page=${data.issued.page - 1}`}>Previous</ButtonLink>}
                    {data.issued.page < data.issued.pages && <ButtonLink variant="secondary" href={`/dashboard/rewards?${status ? `status=${status}&` : ""}page=${data.issued.page + 1}`}>Next</ButtonLink>}
                  </div>
                </div>
              </>
            )}
            <p className="px-5 pb-4 text-sm text-muted">“Expired” includes rewards past their expiry date that have not yet been swept. Redemption codes are never listed.</p>
          </Card>
        </div>
      )}
    </>
  );
}
