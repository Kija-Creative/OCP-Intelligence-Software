import Link from "next/link";
import { notFound } from "next/navigation";
import type { ReactNode } from "react";
import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { formatLocal, hoursBetween } from "@/lib/time";
import { isAllowedBookingUrl } from "@/lib/security/urls";
import { Badge, ButtonLink, Card, EmptyState, ErrorState, ModeBadge, Notice, PageHeader, Stat, money, num, pct, tableClass } from "@/components/shared/ui";
import { ActionButton, FlashProvider } from "@/components/campaigns/flash";
import { SendingMode } from "@/components/campaigns/mode-banner";
import { safeLoad } from "@/components/campaigns/safe-load";
import {
  describeEstimate, loadCampaignDetail, loadMessages, loadRecipients, loadTemplatePreviews, rewardCostPerStamp, triggerLabel, type RecipientFilter,
} from "@/modules/campaigns/admin-queries";
import { campaignInScope } from "@/modules/campaigns/commands";
import { classStopReason } from "@/modules/campaigns/eligibility";
import { explainExclusion, explainSuppression, OBJECTIVE_LABELS, STATUS_LABELS, STATUS_TONES } from "@/modules/campaigns/labels";
import { budgetStatus } from "@/modules/campaigns/service";
import { loadSendTarget } from "@/modules/campaigns/send-target";
import { campaignResults } from "@/modules/attribution/service";
import { loadBudgetRow, loadSettings } from "@/modules/settings/service";
import { loadFooterInputs } from "@/modules/settings/templates";
import { ScrollRegion } from "@/components/shared/scroll-region";
import {
  approveCampaignAction, buildRecipientsAction, cancelCampaignAction, pauseCampaignAction, queueCampaignAction, resumeCampaignAction, runDeliveryAction, submitForApprovalAction,
} from "../actions";

export const metadata = { title: "Campaign" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const FILTERS: RecipientFilter[] = ["all", "eligible", "holdout", "excluded"];
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 border-b border-line/70 py-2 sm:grid-cols-[13rem_1fr] sm:gap-4">
      <dt className="text-sm font-semibold uppercase tracking-wide text-muted">{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

function Check({ ok, warn, children }: { ok: boolean; warn?: boolean; children: ReactNode }) {
  return (
    <li className="flex gap-3 py-2">
      <Badge tone={ok ? "good" : warn ? "warn" : "bad"}>{ok ? "OK" : warn ? "CHECK" : "BLOCKED"}</Badge>
      <span className="text-[15px]">{children}</span>
    </li>
  );
}

export default async function CampaignDetailPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const sp = await searchParams;
  const filter = FILTERS.find((f) => f === first(sp.r)) ?? "all";
  const role = ctx.session.role;
  const canManage = hasPermission(role, "campaigns.manage");
  const canApprove = hasPermission(role, "campaigns.approve");
  const showNames = hasPermission(role, "members.view");

  const loaded = await safeLoad("campaign detail", () => ctx.run(async (tx) => {
    const detail = await loadCampaignDetail(tx, ctx.org.id, id);
    if (!detail) return { detail: null } as const;
    const settings = await loadSettings(tx, ctx.org.id);
    const footer = await loadFooterInputs(tx, ctx.org.id);
    // One transaction connection: queries run one after another (concurrent queries on a single client are deprecated in node-postgres).
    const recipients = await loadRecipients(tx, ctx.org.id, id, { filter, showNames, tz: ctx.org.tz });
    const messages = await loadMessages(tx, ctx.org.id, id, { showNames });
    const results = await campaignResults(tx, { organizationId: ctx.org.id, campaignId: id, variableCostPerAttendanceCents: settings.costs.variableCostPerAttendanceCents });
    const budget = await budgetStatus(tx, ctx.org.id, ctx.now);
    const budgetRow = await loadBudgetRow(tx, ctx.org.id, ctx.now);
    const perStamp = await rewardCostPerStamp(tx, ctx.org.id);
    const previews = await loadTemplatePreviews(tx, ctx.org.id, detail.campaign, detail.targetClass, footer, ctx.org.tz);
    const studios = new Map((await tx.query<{ id: string; name: string }>("select id, name from locations where organization_id = $1", [ctx.org.id])).rows.map((r) => [r.id, r.name] as const));
    return { detail, settings, footer, recipients, messages, results, budget, budgetRow, perStamp, previews, studios } as const;
  }));
  const target = await loadSendTarget(ctx.db, ctx.org.id);

  if (!loaded) return (<><PageHeader title="Campaign" /><ErrorState title="This campaign could not be loaded">Please reload the page. If it keeps happening, contact support.</ErrorState></>);
  if (!loaded.detail || !campaignInScope({ locationIds: ctx.session.locationIds }, loaded.detail.campaign)) notFound();
  const { detail, settings, footer, recipients, messages, results, budget, budgetRow, perStamp, previews, studios } = loaded;
  const c = detail.campaign;
  const tz = ctx.org.tz;
  const eligible = detail.recipients.eligible;
  const studioNames = c.location_ids.length === 0 ? "All studios" : c.location_ids.map((l) => studios.get(l) ?? "Studio").join(", ");

  // ---- pre-flight (everything the engine will re-check, shown BEFORE anyone approves)
  const facts = detail.targetClass;
  const linkSource = [
    facts?.bookingUrl && isAllowedBookingUrl(facts.bookingUrl, settings.messaging.allowedLinkHosts) ? "the class's own booking link" : null,
    facts?.scheduleUrl && isAllowedBookingUrl(facts.scheduleUrl, settings.messaging.allowedLinkHosts) ? "the studio's schedule page" : null,
    settings.branding.scheduleUrl && isAllowedBookingUrl(settings.branding.scheduleUrl, settings.messaging.allowedLinkHosts) ? "the organization's schedule page" : null,
  ].find(Boolean);
  const stop = c.objective === "quiet_class" && facts && ["draft", "pending_approval", "approved"].includes(c.status)
    ? classStopReason({ status: facts.status, hoursUntilStart: hoursBetween(ctx.now, facts.startsAt), bookable: facts.bookable, confirmed: facts.confirmed }, settings.occupancy)
    : null;
  const extra = c.status === "running" ? 0 : c.estimated_reward_cost_cents + c.estimated_delivery_cost_cents;
  const overBudget = budget.budgetCents !== null && budget.usedCents + extra > budget.budgetCents;
  const templatesOk = previews.every((p) => p.preview.ok);
  const live = ["draft", "pending_approval", "approved"].includes(c.status);

  // ---- actions
  const a = {
    build: buildRecipientsAction.bind(null, id), submit: submitForApprovalAction.bind(null, id), approve: approveCampaignAction.bind(null, id),
    queue: queueCampaignAction.bind(null, id), pause: pauseCampaignAction.bind(null, id), resume: resumeCampaignAction.bind(null, id),
    cancel: cancelCampaignAction.bind(null, id), deliver: runDeliveryAction.bind(null, id),
  };
  const cancelText = "Cancel this campaign?\n\nThis stops NEW messages and suppresses any that are still queued. It does NOT cancel bonus stamps already promised: members who booked while the promotion was open still receive them after verified attendance.";
  const queueText = `Queue ${eligible} message(s) and start this campaign?\n\n${target.text}\n\nEvery message is re-checked just before sending.`;

  const filterLabel: Record<RecipientFilter, string> = { all: "All", eligible: "Eligible", holdout: "Holdout", excluded: "Excluded" };
  const filterCount: Record<RecipientFilter, number> = { all: eligible + detail.recipients.holdout + detail.recipients.excluded, eligible, holdout: detail.recipients.holdout, excluded: detail.recipients.excluded };

  return (
    <>
      <PageHeader
        title={c.name}
        subtitle={<span className="flex flex-wrap items-center gap-2"><Badge tone={STATUS_TONES[c.status]}>{STATUS_LABELS[c.status]}</Badge><span>{OBJECTIVE_LABELS[c.objective] ?? c.objective}</span>{detail.autoDrafted && <Badge tone="info" title="Drafted by the scheduler, not by a person">Auto-drafted</Badge>}</span>}
        actions={<ButtonLink href="/dashboard/campaigns" variant="secondary">All campaigns</ButtonLink>}
      />
      <div className="mb-6 rounded-2xl border border-line bg-card p-4"><SendingMode target={target} /></div>

      <FlashProvider>
        <div className="space-y-6">
          <Card title="Actions">
            {!canManage ? (
              <Notice tone="info" title="View only">Your role can read this campaign but not change it.</Notice>
            ) : ["completed", "canceled", "failed"].includes(c.status) ? (
              <p className="text-[15px] text-muted">This campaign is {STATUS_LABELS[c.status].toLowerCase()}; there is nothing further to do. {c.stopped_reason ? `Reason recorded: ${c.stopped_reason}.` : ""}</p>
            ) : (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center gap-3">
                  {["draft", "pending_approval", "approved"].includes(c.status) && <ActionButton action={a.build} variant="secondary" pendingLabel="Building…">{eligible + detail.recipients.holdout + detail.recipients.excluded > 0 ? "Refresh recipients" : "Build recipients"}</ActionButton>}
                  {c.status === "draft" && <ActionButton action={a.submit} disabled={eligible === 0} title={eligible === 0 ? "Build the recipient list first" : undefined} pendingLabel="Submitting…">Submit for approval</ActionButton>}
                  {c.status === "pending_approval" && canApprove && <ActionButton action={a.approve} variant="accent" disabled={eligible === 0} title={eligible === 0 ? "Build the recipient list first so you can review it" : undefined} pendingLabel="Approving…">Approve</ActionButton>}
                  {c.status === "approved" && <ActionButton action={a.queue} confirm={queueText} pendingLabel="Queueing…">Queue and start</ActionButton>}
                  {c.status === "running" && <ActionButton action={a.deliver} variant="secondary" pendingLabel="Delivering…" title="Process due messages for this organization now">Run delivery now</ActionButton>}
                  {["running", "scheduled"].includes(c.status) && <ActionButton action={a.pause} variant="secondary" pendingLabel="Pausing…">Pause</ActionButton>}
                  {c.status === "paused" && <ActionButton action={a.resume} pendingLabel="Resuming…">Resume</ActionButton>}
                  <ActionButton action={a.cancel} variant="danger" confirm={cancelText} pendingLabel="Canceling…">Cancel campaign</ActionButton>
                </div>
                {c.status === "pending_approval" && !canApprove && <Notice tone="warn" title="Waiting for an owner or administrator">Only an owner or administrator can approve a campaign. Build the recipient list now so they can review it.</Notice>}
                {c.status === "approved" && <p className="text-[15px] text-muted">Approved{detail.approverName ? ` by ${detail.approverName}` : ""}. Nothing has been sent yet. Queueing creates one message per eligible recipient; each is re-checked just before it is sent. {target.allMock ? "Messages go to MOCK providers." : ""}</p>}
                {c.status === "running" && <p className="text-[15px] text-muted">Delivery also runs automatically every few minutes (see Automations). {target.allMock ? "Delivery goes to MOCK providers, so nothing reaches a member." : ""}</p>}
                <p className="text-sm text-muted">Cancelling stops NEW messages only. Bonus stamps already promised to members who booked stay valid.</p>
              </div>
            )}
          </Card>

          <section aria-labelledby="sum" className="space-y-3">
            <h2 id="sum" className="sr-only">Summary</h2>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Eligible recipients" value={num(eligible)} hint={detail.recipients.evaluatedAt ? `Built ${formatLocal(detail.recipients.evaluatedAt, tz)}` : "Recipient list not built yet"} />
              <Stat label="Holdout" value={num(detail.recipients.holdout)} hint={`${c.holdout_pct}% randomly withheld to measure real impact`} />
              <Stat label="Excluded" value={num(detail.recipients.excluded)} hint="Each with a stated reason below" />
              <Stat label="Messages sent" value={num(detail.messages.sent)} hint={`${num(detail.messages.suppressed)} suppressed · ${num(detail.messages.failed)} failed${detail.messages.queued ? ` · ${num(detail.messages.queued)} queued` : ""}`} />
            </div>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Delivery cost" value={money(c.estimated_delivery_cost_cents)} estimate hint="Eligible recipients × per-message cost (Settings → Costs)" />
              <Stat label="Bonus-stamp reward cost" value={money(c.estimated_reward_cost_cents)} estimate hint="Cost of bonus stamps if recipients attend, at an assumed attendance rate" />
              <Stat label="Total estimate" value={money(c.estimated_delivery_cost_cents + c.estimated_reward_cost_cents)} estimate hint={describeEstimate(c, eligible, perStamp)} />
              <Stat label="Budget impact" tone={overBudget ? "bad" : "neutral"}
                value={budget.budgetCents === null ? "No budget set" : `${money(budget.usedCents + extra)} / ${money(budget.budgetCents)}`}
                hint={budget.budgetCents === null ? "This month's spending is not capped." : overBudget
                  ? `Queueing would exceed this month's budget${budgetRow.exceptionCents > 0 ? " even with the approved exception" : ""}. An administrator can approve an exception in Settings.`
                  : `This month after ${live ? "adding this campaign's estimate" : "this campaign"}${budgetRow.exceptionCents > 0 ? `, including a ${money(budgetRow.exceptionCents)} approved exception` : ""}.`} />
            </div>
          </section>

          {live && (
            <Card title="Pre-flight checks">
              <ul className="divide-y divide-line/70">
                <Check ok={eligible > 0}>{eligible > 0 ? `${eligible} eligible recipient(s) were found.` : "No one is eligible yet. Build the recipient list and review the exclusion reasons."}</Check>
                <Check ok={Boolean(linkSource)}>{linkSource ? `Messages will link to ${linkSource} (a verified address on an allowed host).` : "No verified booking link is available, so every message would be suppressed (no_verified_link). Set the schedule URL in Settings → Branding and make sure its host is in the allowed link hosts."}</Check>
                <Check ok={templatesOk}>{templatesOk ? `Template found for ${previews.map((p) => p.channel.toUpperCase()).join(" and ")}.` : "A message template is missing or cannot be rendered. See the preview below."}</Check>
                {c.objective === "quiet_class" && <Check ok={!stop} warn={Boolean(stop)}>{stop ? `The target class cannot be promoted right now: ${stop.replace(/_/g, " ")}. The engine will refuse to message for it.` : "The target class is still promotable (not full, not too close to its start)."}</Check>}
                <Check ok={!overBudget}>{overBudget ? "Queueing would be refused: it would exceed the monthly campaign budget." : budget.budgetCents === null ? "No monthly budget is set, so spending is not capped." : "Within this month's campaign budget."}</Check>
                <Check ok={!footer.addressIsPlaceholder} warn>{footer.addressIsPlaceholder ? "The business mailing address is still the demo placeholder. Marketing messages must carry the real registered address before any live send (Settings → Messaging)." : "The compliance footer carries the business name, mailing address and an unsubscribe link."}</Check>
                <Check ok={target.allMock} warn>{target.allMock ? "Delivery is MOCK: nothing reaches a member." : target.text}</Check>
              </ul>
            </Card>
          )}

          <Card title="Rules in force">
            <dl>
              <Row label="Rules version"><span className="font-bold">v{c.rules_version}</span> <span className="text-muted">· the exact rules are snapshotted at creation and recorded on every message and recipient</span></Row>
              <Row label="Objective">{OBJECTIVE_LABELS[c.objective] ?? c.objective}</Row>
              <Row label="Who">{triggerLabel(c.trigger_rule)}</Row>
              {facts && <Row label="Target class"><Link className="font-semibold text-brand underline" href={`/dashboard/classes/${facts.classId}`}>{facts.className}</Link> · {facts.locationName} · {formatLocal(facts.startsAt, tz)} · {facts.confirmed}/{facts.bookable} reserved</Row>}
              <Row label="Studios">{studioNames}</Row>
              <Row label="Channels">{c.channels.map((ch) => (ch === "sms" ? "SMS" : "Email")).join(", ")} <span className="text-muted">· first channel the member has opted in to</span></Row>
              <Row label="Holdout">{c.holdout_pct}% <span className="text-muted">· a random group of eligible members deliberately not messaged, so lift can be measured</span></Row>
              <Row label="Incentive">{c.incentive.multiplier ? `${c.incentive.multiplier}x loyalty stamps for attending${typeof c.incentive.expected_conversion_rate === "number" ? ` (cost estimate assumes ${Math.round(c.incentive.expected_conversion_rate * 100)}% attend)` : ""}` : "None (win-back messages invite the member back; they earn the normal stamp)"}</Row>
              {c.incentive.multiplier ? <Row label="Bonus promotion">{detail.promotion ? <><Badge tone={detail.promotion.status === "active" ? "good" : "neutral"}>{detail.promotion.status}</Badge> {detail.promotion.multiplier}x for this class only</> : <span className="text-muted">Opened when the campaign is queued (never before messages exist).</span>}</Row> : null}
              <Row label="Start">{c.scheduled_at ? formatLocal(c.scheduled_at, tz) : "As soon as it is approved and queued"} <span className="text-muted">· never during quiet hours ({settings.messaging.quietHours.start} to {settings.messaging.quietHours.end})</span></Row>
              <Row label="Created">{formatLocal(c.created_at, tz)}{detail.creatorName ? ` by ${detail.creatorName}` : detail.autoDrafted ? " by the scheduler" : ""}</Row>
              {c.approved_at && <Row label="Approved">{formatLocal(c.approved_at, tz)}{detail.approverName ? ` by ${detail.approverName}` : ""}</Row>}
              {c.stopped_reason && <Row label="Stopped because">{c.stopped_reason}</Row>}
            </dl>
            <details className="mt-3">
              <summary className="min-h-11 cursor-pointer py-2 font-semibold text-brand">Raw rules snapshot (v{c.rules_version}) and history</summary>
              <ul className="mt-2 space-y-2">
                {detail.rulesHistory.map((r) => (
                  <li key={r.version}>
                    <p className="text-sm font-semibold">Version {r.version} · {formatLocal(r.createdAt, tz)}</p>
                    <pre className="mt-1 max-h-64 overflow-auto rounded-xl bg-[#f0eee6] p-3 text-sm">{JSON.stringify(r.rules, null, 2)}</pre>
                  </li>
                ))}
              </ul>
            </details>
          </Card>

          <Card title="Message preview">
            <Notice tone="info" title="SAMPLE values">The member&apos;s first name and the booking link below are <strong>SAMPLE</strong> values (the real link is the studio&apos;s verified address). {facts ? "Class details come from the target class." : "Class details are SAMPLE values."} The compliance footer is the real one.</Notice>
            <div className="mt-4 grid gap-4 lg:grid-cols-2">
              {previews.map((p) => (
                <div key={p.channel} className="rounded-xl border border-line p-4">
                  <p className="mb-2 flex flex-wrap items-center gap-2 font-bold">{p.channel === "sms" ? "SMS" : "Email"} <Badge tone="warn">SAMPLE</Badge>
                    <span className="text-sm font-normal text-muted">{p.missing ? "no template" : p.builtin ? "built-in default text" : `template version ${p.templateVersion}`}</span></p>
                  {p.preview.ok ? (
                    <>
                      {p.preview.subject && <p className="mb-2"><span className="text-sm font-semibold uppercase text-muted">Subject</span><br />{p.preview.subject}</p>}
                      <pre className="whitespace-pre-wrap break-words rounded-xl bg-[#f0eee6] p-3 font-sans text-[15px]">{p.preview.body}</pre>
                      <p className="mt-1 text-sm text-muted">{p.preview.characters} characters{p.preview.smsSegments ? ` · about ${p.preview.smsSegments} SMS segment(s)` : ""}</p>
                    </>
                  ) : <ErrorState title="Cannot be rendered">{p.preview.problems.join(" ")}</ErrorState>}
                </div>
              ))}
            </div>
            {hasPermission(role, "settings.manage") && <p className="mt-3 text-sm"><Link className="font-semibold text-brand underline" href="/dashboard/templates">Edit templates</Link></p>}
          </Card>

          <Card title="Recipients" action={<span className="text-sm text-muted">{recipients.rows.length < recipients.total ? `Showing the top ${recipients.rows.length} of ${num(recipients.total)}` : `${num(recipients.total)} shown`}</span>}>
            <nav aria-label="Recipient filter" className="mb-3 flex flex-wrap gap-2" id="recipients">
              {FILTERS.map((f) => (
                <Link key={f} href={`/dashboard/campaigns/${id}?r=${f}#recipients`} scroll={false} aria-current={f === filter ? "true" : undefined}
                  className={`inline-flex min-h-11 items-center rounded-xl border px-3 font-semibold ${f === filter ? "border-brand bg-brand text-white" : "border-line bg-card text-brand hover:bg-[#efece4]"}`}>
                  {filterLabel[f]} ({num(filterCount[f])})
                </Link>
              ))}
            </nav>
            {detail.exclusionReasons.length > 0 && (filter === "all" || filter === "excluded") && (
              <ul className="mb-3 flex flex-wrap gap-2 text-sm">
                {detail.exclusionReasons.map((r) => <li key={r.reason}><Badge tone="neutral">{num(r.n)} · {explainExclusion(r.reason)}</Badge></li>)}
              </ul>
            )}
            {recipients.rows.length === 0 ? (
              <EmptyState title={filterCount.all === 0 ? "The recipient list has not been built" : "No recipients in this view"}>
                {filterCount.all === 0 ? "Use “Build recipients” to evaluate every member against the rules. Nothing is sent by doing so." : "Try another filter."}
              </EmptyState>
            ) : (
              <ScrollRegion className={tableClass.wrap}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Recipient preview with the reason and ranking signals for each member</caption>
                  <thead><tr>{["Member", "Outcome", "Why", "Ranking signals", "Channel", ...(c.objective === "last_minute_vacancy" ? ["Invited in"] : []), ...(c.objective === "win_back" ? ["Suggested class"] : [])].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {recipients.rows.map((r) => (
                      <tr key={r.id}>
                        <td className={tableClass.td}>{showNames ? <Link className="font-semibold text-brand underline" href={`/dashboard/members/${r.memberId}`}>{r.displayName}</Link> : r.displayName}</td>
                        <td className={tableClass.td}>
                          <Badge tone={r.status === "excluded" ? "neutral" : r.status === "holdout" ? "info" : r.status === "failed" ? "bad" : r.status === "suppressed" ? "warn" : "good"}>{r.status === "excluded" ? "Excluded" : r.status === "holdout" ? "Holdout" : r.status === "eligible" ? "Eligible" : r.status === "converted" ? "Booked" : r.status.charAt(0).toUpperCase() + r.status.slice(1)}</Badge>
                        </td>
                        <td className={tableClass.td}>
                          {r.status === "excluded" ? explainExclusion(r.exclusionReason)
                            : r.status === "holdout" ? "Eligible, randomly withheld to measure the campaign's real effect"
                            : r.daysSinceLast !== null ? `${r.daysSinceLast} day(s) since last attended${r.risk ? ` · ${r.risk.replace("_", " ")}` : ""}`
                            : "Passed every eligibility check"}
                        </td>
                        <td className={tableClass.td}>
                          {r.signals.length > 0 ? <>{r.signals.join(", ")}<div className="text-sm text-muted">score {r.relevance}</div></> : r.matchScore !== null ? <span>match score {r.matchScore}</span> : <span className="text-muted">None</span>}
                        </td>
                        <td className={tableClass.td}>{r.channel ? (r.channel === "sms" ? "SMS" : "Email") : <span className="text-muted">None</span>}</td>
                        {c.objective === "last_minute_vacancy" && <td className={tableClass.td}>{r.wave !== null ? `Wave ${r.wave}${r.wave === 1 ? " (first)" : ""}` : <span className="text-muted">Not invited</span>}</td>}
                        {c.objective === "win_back" && <td className={tableClass.td}>{r.suggestedClass ? <Link className="text-brand underline" href={`/dashboard/classes/${r.suggestedClass.id}`}>{r.suggestedClass.label}</Link> : <span className="text-muted">None</span>}</td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
            {!showNames && <p className="mt-2 text-sm text-muted">Member names are hidden for your role.</p>}
          </Card>

          <Card title="Messages" action={<span className="text-sm text-muted">{messages.total === 0 ? "None yet" : messages.rows.length < messages.total ? `Showing ${messages.rows.length} of ${num(messages.total)}` : `${num(messages.total)} total`}</span>}>
            {messages.rows.length === 0 ? (
              <EmptyState title="No messages have been queued">Messages are created when the campaign is queued, one per eligible recipient.</EmptyState>
            ) : (
              <ScrollRegion className={tableClass.wrap}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Messages with delivery status and suppression reason</caption>
                  <thead><tr>{["Member", "Channel", "Status", "Reason", "Provider", "Scheduled", "Sent", "Cost"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {messages.rows.map((m) => (
                      <tr key={m.id}>
                        <td className={tableClass.td}>{m.displayName}</td>
                        <td className={tableClass.td}>{m.channel === "sms" ? "SMS" : m.channel === "email" ? "Email" : m.channel}</td>
                        <td className={tableClass.td}><Badge tone={m.status === "sent" || m.status === "delivered" ? "good" : m.status === "failed" ? "bad" : m.status === "suppressed" ? "warn" : "neutral"}>{m.status}</Badge></td>
                        <td className={tableClass.td}>{m.status === "suppressed" ? explainSuppression(m.suppressionReason) : m.status === "failed" ? (m.error ?? "Failed") : m.attempts > 1 ? `${m.attempts} attempts` : <span className="text-muted">—</span>}</td>
                        <td className={tableClass.td}>{m.provider.startsWith("mock") ? <><ModeBadge mode="mock" /> <span className="text-sm text-muted">{m.provider}</span></> : m.provider}</td>
                        <td className={tableClass.td}>{formatLocal(m.scheduledFor, tz)}</td>
                        <td className={tableClass.td}>{m.sentAt ? formatLocal(m.sentAt, tz) : <span className="text-muted">—</span>}</td>
                        <td className={tableClass.td + " tabular-nums"}>{m.costCents ? money(m.costCents) : "—"}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </ScrollRegion>
            )}
            {detail.suppressionReasons.length > 0 && <ul className="mt-3 flex flex-wrap gap-2 text-sm">{detail.suppressionReasons.map((r) => <li key={r.reason}><Badge tone="warn">{num(r.n)} suppressed · {explainSuppression(r.reason)}</Badge></li>)}</ul>}
          </Card>

          <Card title="Results">
            {!results || (results.treatment + results.holdout === 0 && results.sent === 0) ? (
              <EmptyState title="No results yet">Results appear after messages have been sent and the daily attribution job (reconcile_campaign_attribution, see Automations) has matched later bookings to recipients.</EmptyState>
            ) : (
              <div className="space-y-5">
                <Notice tone={results.bookingLift.reliability === "significant" ? "good" : "warn"} title="How to read this">{results.caveat}</Notice>
                <p className="text-[15px]"><span className="font-semibold">Conversion means:</span> {results.conversionDefinition}.</p>
                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                  <Stat label="Sent" value={num(results.sent)} hint={`${num(results.suppressed)} suppressed · ${num(results.failed)} failed`} />
                  <Stat label="Treated / holdout" value={`${num(results.treatment)} / ${num(results.holdout)}`} hint="Randomly assigned eligible members" />
                  <Stat label="Direct bookings" value={num(results.directBookings)} hint="Booked the exact promoted class after the message. Not proof of cause." />
                  <Stat label="Other bookings by recipients" value={num(results.estimatedBookings)} estimate hint="Bookings inside the attribution window that are not the promoted class" />
                </div>
                <div className="rounded-xl border border-line p-4">
                  <h3 className="flex flex-wrap items-center gap-2 font-bold">Booking lift vs the holdout <Badge tone={results.bookingLift.reliability === "significant" ? "good" : results.bookingLift.reliability === "no_holdout" ? "bad" : "warn"}>{results.bookingLift.reliability.replace("_", " ")}</Badge></h3>
                  {results.bookingLift.reliability === "no_holdout" ? (
                    <p className="mt-1 text-[15px]">There was no holdout group, so no lift can be estimated.</p>
                  ) : (
                    <dl className="mt-2 grid gap-x-8 gap-y-1 sm:grid-cols-2">
                      <div><dt className="text-sm text-muted">Booked, messaged group</dt><dd className="font-bold tabular-nums">{pct(results.bookingLift.rateTreatment, 1)}</dd></div>
                      <div><dt className="text-sm text-muted">Booked, holdout group</dt><dd className="font-bold tabular-nums">{pct(results.bookingLift.rateHoldout, 1)}</dd></div>
                      <div><dt className="text-sm text-muted">Lift <Badge tone="warn">ESTIMATE</Badge></dt><dd className="font-bold tabular-nums">{(results.bookingLift.lift * 100).toFixed(1)} points <span className="font-normal text-muted">(95% interval {(results.bookingLift.ciLow * 100).toFixed(1)} to {(results.bookingLift.ciHigh * 100).toFixed(1)})</span></dd></div>
                      <div><dt className="text-sm text-muted">Extra bookings caused <Badge tone="warn">ESTIMATE</Badge></dt><dd className="font-bold tabular-nums">{results.bookingLift.incrementalConversions.toFixed(1)}</dd></div>
                    </dl>
                  )}
                  <p className="mt-2 text-sm text-muted">{results.bookingLiftNote}</p>
                </div>
                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                  <Stat label="Revenue after message, direct" value={money(results.grossRevenueCents.direct)} hint="Gross, observed. Not incremental." />
                  <Stat label="Revenue after message, other" value={money(results.grossRevenueCents.estimated)} estimate hint="Gross, within the window. Not incremental." />
                  <Stat label="Incremental revenue" estimate value={results.incrementalRevenueCents ? money(results.incrementalRevenueCents.estimate) : "Not available"}
                    hint={results.incrementalRevenueCents ? `95% interval ${money(results.incrementalRevenueCents.ciLow)} to ${money(results.incrementalRevenueCents.ciHigh)}` : "Needs a holdout group and both groups to have members."} />
                  <Stat label="Cost per extra booking" estimate value={results.costPerIncrementalBookingCents === null ? "Not defined" : money(results.costPerIncrementalBookingCents)}
                    hint={results.costPerIncrementalBookingCents === null ? "No measurable extra bookings, so a cost per booking would be meaningless." : "Delivery plus reward cost ÷ estimated extra bookings"} />
                </div>
                <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
                  <Stat label="Delivery cost" value={money(results.costs.communicationCents)} hint="Recorded for sent messages" />
                  <Stat label="Reward fulfilment cost" value={money(results.costs.rewardFulfillmentCents)} hint="Recorded for rewards issued to recipients" />
                  <Stat label="Estimated reward cost" value={money(results.costs.estimatedRewardCents)} estimate hint="From the recipient-build estimate" />
                  <Stat label="Contribution after costs" estimate value={results.incrementalContributionCents === null ? "Not available" : money(results.incrementalContributionCents)} hint="Estimated incremental revenue less delivery, reward and variable class costs" />
                </div>
              </div>
            )}
          </Card>
        </div>
      </FlashProvider>
    </>
  );
}
