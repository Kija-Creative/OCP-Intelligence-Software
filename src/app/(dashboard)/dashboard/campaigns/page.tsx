import Link from "next/link";
import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { formatLocal } from "@/lib/time";
import { Badge, ButtonLink, buttonClass, Card, EmptyState, ErrorState, Meter, Notice, PageHeader, money, num, tableClass } from "@/components/shared/ui";
import { SendingMode } from "@/components/campaigns/mode-banner";
import { safeLoad } from "@/components/campaigns/safe-load";
import { listAutoDrafts, listCampaigns } from "@/modules/campaigns/admin-queries";
import { CAMPAIGN_STATUSES, OBJECTIVE_LABELS, STATUS_LABELS, STATUS_TONES } from "@/modules/campaigns/labels";
import { budgetStatus, type CampaignStatus } from "@/modules/campaigns/service";
import { loadSendTarget } from "@/modules/campaigns/send-target";
import { loadBudgetRow } from "@/modules/settings/service";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Campaigns" };

type SP = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function CampaignsPage({ searchParams }: { searchParams: Promise<SP> }) {
  const ctx = await staffContext("reports.view");
  const sp = await searchParams;
  const rawStatus = first(sp.status);
  const rawObjective = first(sp.objective);
  const status = CAMPAIGN_STATUSES.find((s) => s === rawStatus);
  const objective = rawObjective && rawObjective in OBJECTIVE_LABELS ? rawObjective : undefined;
  const canManage = hasPermission(ctx.session.role, "campaigns.manage");

  const data = await safeLoad("campaigns list", () => ctx.run(async (tx) => {
    const studios = new Map((await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1", [ctx.org.id])).rows.map((r) => [r.id, r.name] as const));
    return {
      rows: await listCampaigns(tx, ctx.org.id, { status, objective, locationScope: ctx.locationScope }),
      drafts: await listAutoDrafts(tx, ctx.org.id, ctx.locationScope),
      budget: await budgetStatus(tx, ctx.org.id, ctx.now),
      budgetRow: await loadBudgetRow(tx, ctx.org.id, ctx.now),
      studios,
    };
  }));
  const target = await loadSendTarget(ctx.db, ctx.org.id);

  if (!data) return (<><PageHeader title="Campaigns" /><ErrorState title="Campaigns could not be loaded">Please reload the page. If it keeps happening, contact support.</ErrorState></>);
  const { rows, drafts, budget, budgetRow, studios } = data;
  const studioNames = (ids: string[]) => (ids.length === 0 ? "All studios" : ids.map((i) => studios.get(i) ?? "Studio").join(", "));
  const sel = "min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base";
  const used = budget.budgetCents && budget.budgetCents > 0 ? budget.usedCents / budget.budgetCents : 0;

  return (
    <>
      <PageHeader
        title="Campaigns"
        subtitle="Every campaign is a draft until an owner or administrator approves it. Messages are re-checked against consent, the do-not-contact list, frequency limits and class capacity immediately before each send."
        actions={<>
          {hasPermission(ctx.session.role, "settings.manage") && <ButtonLink href="/dashboard/templates" variant="secondary">Message templates</ButtonLink>}
          {canManage && <ButtonLink href="/dashboard/campaigns/new">New campaign</ButtonLink>}
        </>}
      />

      <div className="space-y-6">
        <Card title="Delivery mode">
          <SendingMode target={target} />
        </Card>

        <Card title="This month's campaign budget">
          {budget.budgetCents === null ? (
            <Notice tone="warn" title="No campaign budget is set for this month">
              Spending is not capped. {hasPermission(ctx.session.role, "settings.manage") ? <>Set one in <Link className="font-semibold underline" href="/dashboard/settings#budget">Settings</Link>.</> : "An administrator can set one in Settings."}
            </Notice>
          ) : (
            <div className="space-y-3">
              <div className="flex flex-wrap items-baseline gap-x-6 gap-y-1">
                <p><span className="text-2xl font-extrabold tabular-nums">{money(budget.usedCents)}</span> <span className="text-muted">of {money(budget.budgetCents)} used</span></p>
                <p className="font-semibold">{(budget.remainingCents ?? 0) >= 0 ? `${money(budget.remainingCents ?? 0)} remaining` : <span className="text-bad">{money(-(budget.remainingCents ?? 0))} over budget</span>}</p>
                {budgetRow.exceptionCents > 0 && <Badge tone="warn" title="Approved by an administrator">Includes {money(budgetRow.exceptionCents)} approved exception{budgetRow.exceptionApprovedBy ? ` (${budgetRow.exceptionApprovedBy.name})` : ""}</Badge>}
              </div>
              <Meter value={Math.min(budget.usedCents, budget.budgetCents)} max={budget.budgetCents} label="Campaign budget used" tone={used >= 1 ? "bad" : used >= 0.8 ? "accent" : "brand"} />
              <p className="text-sm text-muted">Used = delivery cost of messages already sent ({money(budget.deliveryCents)}) + <span className="font-semibold">ESTIMATED</span> bonus-stamp reward cost committed by running and completed campaigns ({money(budget.committedRewardCents)}). A campaign that would push this over budget cannot be queued until an administrator approves an exception.</p>
            </div>
          )}
        </Card>

        {drafts.length > 0 && (
          <Card title={`Auto-drafted, awaiting approval (${drafts.length})`}>
            <p className="mb-3 text-[15px] text-muted">The scheduler found upcoming classes below the low-occupancy threshold and drafted these quiet-class campaigns. <strong>Nothing has been sent.</strong> Open one, build the recipient list, review who would be messaged and what it costs, then approve or cancel it.</p>
            <ul className="divide-y divide-line/70">
              {drafts.map((d) => (
                <li key={d.id} className="flex flex-wrap items-center justify-between gap-3 py-3">
                  <div>
                    <Link href={`/dashboard/campaigns/${d.id}`} className="font-bold text-brand underline">{d.className ?? d.name}</Link>
                    <p className="text-sm text-muted">{d.locationName ?? studioNames(d.locationIds)}{d.startsAt ? ` · ${formatLocal(d.startsAt, ctx.org.tz)}` : ""}{d.evaluatedHoursBefore ? ` · found about ${d.evaluatedHoursBefore} h before the class` : ""}</p>
                  </div>
                  <div className="flex items-center gap-2">
                    <Badge tone={d.recipients.eligible > 0 ? "info" : "neutral"}>{d.recipients.eligible > 0 ? `${d.recipients.eligible} eligible` : "Recipients not built yet"}</Badge>
                    <ButtonLink href={`/dashboard/campaigns/${d.id}`} variant="secondary">Review</ButtonLink>
                  </div>
                </li>
              ))}
            </ul>
          </Card>
        )}

        <form method="get" className="no-print flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-card p-4" aria-label="Filter campaigns">
          <label className="flex flex-col text-sm font-semibold text-muted">Status
            <select name="status" defaultValue={status ?? ""} className={sel}>
              <option value="">All statuses</option>
              {CAMPAIGN_STATUSES.map((s) => <option key={s} value={s}>{STATUS_LABELS[s]}</option>)}
            </select>
          </label>
          <label className="flex flex-col text-sm font-semibold text-muted">Objective
            <select name="objective" defaultValue={objective ?? ""} className={sel}>
              <option value="">All objectives</option>
              {Object.entries(OBJECTIVE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
            </select>
          </label>
          <button type="submit" className={buttonClass.primary}>Apply</button>
          {(status || objective) && <Link href="/dashboard/campaigns" className={buttonClass.secondary}>Clear</Link>}
        </form>

        {rows.length === 0 ? (
          <EmptyState title={status || objective ? "No campaigns match these filters" : "No campaigns yet"}
            action={canManage && !status && !objective ? <ButtonLink href="/dashboard/campaigns/new">Create the first campaign</ButtonLink> : undefined}>
            {status || objective ? "Try clearing the filters." : "Create a quiet-class or win-back campaign, or wait for the scheduler to draft one for an under-booked class."}
          </EmptyState>
        ) : (
          <ScrollRegion className={tableClass.wrap}>
            <table className={tableClass.table}>
              <caption className="sr-only">Campaigns with recipient and message counts</caption>
              <thead>
                <tr>{["Campaign", "Status", "Objective", "Studios", "Recipients", "Messages", "Estimated cost", "Start"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr>
              </thead>
              <tbody>
                {rows.map((c) => (
                  <tr key={c.id}>
                    <td className={tableClass.td}>
                      <Link href={`/dashboard/campaigns/${c.id}`} className="font-semibold text-brand underline">{c.name}</Link>
                      <div className="mt-0.5 flex flex-wrap gap-1.5 text-sm text-muted">
                        {c.autoDrafted && <Badge tone="info" title="Drafted by the scheduler">Auto-drafted</Badge>}
                        <span>{c.channels.map((ch) => (ch === "sms" ? "SMS" : "Email")).join(" + ")}</span>
                        <span>· holdout {c.holdoutPct}%</span>
                      </div>
                    </td>
                    <td className={tableClass.td}><Badge tone={STATUS_TONES[c.status as CampaignStatus]}>{STATUS_LABELS[c.status as CampaignStatus]}</Badge></td>
                    <td className={tableClass.td}>{OBJECTIVE_LABELS[c.objective] ?? c.objective}</td>
                    <td className={tableClass.td}>{studioNames(c.locationIds)}</td>
                    <td className={tableClass.td}>
                      <span className="font-bold tabular-nums">{num(c.recipients.eligible)}</span> eligible
                      <div className="text-sm text-muted">{num(c.recipients.holdout)} holdout · {num(c.recipients.excluded)} excluded</div>
                    </td>
                    <td className={tableClass.td}>
                      <span className="font-bold tabular-nums">{num(c.messages.sent)}</span> sent
                      <div className="text-sm text-muted">{num(c.messages.suppressed)} suppressed · {num(c.messages.failed)} failed{c.messages.queued ? ` · ${num(c.messages.queued)} queued` : ""}</div>
                    </td>
                    <td className={tableClass.td}>
                      <span className="tabular-nums">{money(c.estimatedDeliveryCostCents + c.estimatedRewardCostCents)}</span> <Badge tone="warn" title="Calculated estimate, not a recorded figure">ESTIMATE</Badge>
                    </td>
                    <td className={tableClass.td}>{c.scheduledAt ? formatLocal(c.scheduledAt, ctx.org.tz) : <span className="text-muted">On approval</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollRegion>
        )}
        <p className="text-sm text-muted">Recipient counts come from the last time the recipient list was built; message counts are recorded outcomes. Estimated cost is delivery plus bonus-stamp reward cost and is never a forecast.</p>
      </div>
    </>
  );
}
