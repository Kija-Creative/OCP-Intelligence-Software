import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { isAllowedBookingUrl } from "@/lib/security/urls";
import { Badge, Card, ErrorState, Notice, PageHeader, money } from "@/components/shared/ui";
import { ActionButton, FlashProvider } from "@/components/campaigns/flash";
import { safeLoad } from "@/components/campaigns/safe-load";
import { BrandingForm, BudgetExceptionForm, BudgetForm, CostsForm, MessagingForm, OccupancyForm, RetentionForm } from "@/components/campaigns/settings-forms";
import { loadSendTarget } from "@/modules/campaigns/send-target";
import { loadBudgetRow, loadSettings } from "@/modules/settings/service";
import { setPromotionalSendingAction } from "./actions";

export const metadata = { title: "Settings" };

const SECTIONS: [string, string][] = [
  ["branding", "Branding"], ["retention", "Retention"], ["occupancy", "Occupancy"], ["messaging", "Messaging"], ["costs", "Costs"], ["budget", "Campaign budget"], ["sending", "Promotional sending"],
];

export default async function SettingsPage() {
  const ctx = await staffContext("settings.manage");
  const data = await safeLoad("settings", () => ctx.run(async (tx) => ({
    s: await loadSettings(tx, ctx.org.id),
    budget: await loadBudgetRow(tx, ctx.org.id, ctx.now),
  })));
  const target = await loadSendTarget(ctx.db, ctx.org.id);
  if (!data) return (<><PageHeader title="Settings" /><ErrorState title="Settings could not be loaded">Please reload the page.</ErrorState></>);
  const { s, budget } = data;
  const isOwner = hasPermission(ctx.session.role, "org.manage");
  const canApprove = hasPermission(ctx.session.role, "campaigns.approve");

  const scheduleHostOk = !s.branding.scheduleUrl || isAllowedBookingUrl(s.branding.scheduleUrl, s.messaging.allowedLinkHosts);
  const addressPlaceholder = /^demo address/i.test(s.messaging.business.mailingAddress);
  const r = s.retention;
  const o = s.occupancy;
  const m = s.messaging;
  const c = s.costs;

  return (
    <>
      <PageHeader title="Settings" subtitle={`Every change is validated, saved as a merge (nothing you do not edit is overwritten) and recorded in the audit log with who changed which setting. Time zone: ${s.timezone}.`} />
      <nav aria-label="Sections" className="no-print mb-6 flex flex-wrap gap-2">
        {SECTIONS.map(([id, label]) => <a key={id} href={`#${id}`} className="inline-flex min-h-11 items-center rounded-xl border border-line bg-card px-3 font-semibold text-brand hover:bg-[#efece4]">{label}</a>)}
      </nav>
      <FlashProvider>
        <div className="space-y-6">
          <Card title={<span id="branding">Branding</span>}>
            {!scheduleHostOk && <div className="mb-4"><Notice tone="warn" title="The schedule page's host is not an allowed link host">Messages will refuse to link to it (and be suppressed as “no verified link”) until its host is added under Messaging → Allowed link hosts.</Notice></div>}
            <BrandingForm defaults={{
              name: s.branding.name, shortName: s.branding.shortName, supportEmail: s.branding.supportEmail, logoUrl: s.branding.logoUrl ?? "",
              scheduleUrl: s.branding.scheduleUrl ?? "", membershipUrl: s.branding.membershipUrl ?? "", termsUrl: s.branding.termsUrl ?? "",
              primaryColor: s.branding.primaryColor, accentColor: s.branding.accentColor, inkColor: s.branding.inkColor,
            }} />
          </Card>

          <Card title={<span id="retention">Retention <Badge tone="neutral">configuration v{r.version}</Badge></span>}>
            <p className="mb-4 text-[15px] text-muted">Controls how member risk is scored. Changing any value raises the version number so earlier risk snapshots can still be interpreted against the rules that produced them. This is an explainable heuristic, not a validated churn prediction.</p>
            <RetentionForm defaults={{
              recentWindowDays: r.recentWindowDays, baselineWindowDays: r.baselineWindowDays, minHistoryClasses: r.minHistoryClasses, newMemberDays: r.newMemberDays,
              weights: { ...r.weights }, upcomingBookingCredit: r.upcomingBookingCredit, declineFullAt: r.declineFullAt, thresholds: { ...r.thresholds }, gapRatio: { ...r.gapRatio },
            }} />
          </Card>

          <Card title={<span id="occupancy">Occupancy</span>}>
            <p className="mb-4 text-[15px] text-muted">Controls which classes count as quiet and how many members may be invited. Auto-drafted campaigns wait for approval. The one exception is freed-spot offers, which are sent without waiting only if you switch that on below.</p>
            <OccupancyForm defaults={{
              lowOccupancyThreshold: o.lowOccupancyThreshold, targetOccupancy: o.targetOccupancy, evaluateHoursBefore: [...o.evaluateHoursBefore], minNoticeHours: o.minNoticeHours,
              minOpenSpots: o.minOpenSpots, maxRecipientsPerClass: o.maxRecipientsPerClass, bonusMultiplier: o.bonusMultiplier, freedSpot: { ...o.freedSpot },
            }} />
          </Card>

          <Card title={<span id="messaging">Messaging</span>}>
            {addressPlaceholder && <div className="mb-4"><Notice tone="warn" title="The postal address is still the demonstration placeholder">Marketing messages must carry the business&apos;s real registered address. Replace it before any live send.</Notice></div>}
            <MessagingForm defaults={{
              quietHours: { ...m.quietHours }, promotionalMaxPer24h: m.promotionalMaxPer24h, promotionalMaxPer7d: m.promotionalMaxPer7d, contactCooldownHours: m.contactCooldownHours,
              allowedLinkHosts: [...m.allowedLinkHosts], business: { ...m.business },
            }} />
          </Card>

          <Card title={<span id="costs">Costs</span>}>
            <CostsForm defaults={{
              smsUnitCostCents: c.smsUnitCostCents, emailUnitCostCents: c.emailUnitCostCents, rewardCosts: { ...c.rewardCosts }, variableCostPerAttendanceCents: c.variableCostPerAttendanceCents,
            }} />
          </Card>

          <Card title={<span id="budget">Campaign budget · {budget.month.slice(0, 7)}</span>}>
            <div className="space-y-5">
              <p className="text-[15px]">
                {budget.budgetCents === null ? "No budget is set for this month, so campaign spending is not capped." : <>Budget <strong>{money(budget.budgetCents)}</strong>{budget.exceptionCents > 0 ? <>, plus an approved exception of <strong>{money(budget.exceptionCents)}</strong>{budget.exceptionApprovedBy ? <> approved by {budget.exceptionApprovedBy.name}</> : null}</> : null}.</>}
              </p>
              <BudgetForm defaults={{ budgetCents: budget.budgetCents ?? 0 }} />
              <div className="border-t border-line pt-5">
                <h3 className="mb-1 font-bold">Administrator-approved exception</h3>
                <p className="mb-3 text-sm text-muted">Lets campaigns go past the budget this month. It is an approval, so only an owner or administrator can record it, and it is stored with the approver&apos;s identity.</p>
                {budget.budgetCents === null ? <Notice tone="info" title="Set this month's budget first">An exception adds to a budget, so there has to be one.</Notice>
                  : canApprove ? <BudgetExceptionForm defaults={{ exceptionCents: budget.exceptionCents }} /> : <Notice tone="info" title="Owners and administrators only">You can set the budget but not approve exceptions to it.</Notice>}
              </div>
            </div>
          </Card>

          <Card title={<span id="sending">Promotional sending <Badge tone={s.promotionalSendingEnabled ? "warn" : "neutral"}>{s.promotionalSendingEnabled ? "ON" : "OFF"}</Badge></span>}>
            <div className="space-y-3">
              <Notice tone={target.allMock ? "info" : "warn"} title={target.allMock ? "No live provider is connected: this switch currently changes nothing" : "A live provider is selected: this switch decides whether real marketing messages leave the system"}>
                This switch is the organization&apos;s explicit permission for <strong>LIVE</strong> providers to send promotional messages. It only affects live providers. {target.allMock ? "Every message today goes to a MOCK provider and is never delivered to anyone, whatever this switch says." : "Messages still need the member&apos;s opt-in, quiet hours, frequency limits and a verified link."} It is OFF by default.
              </Notice>
              {isOwner ? (
                <div className="flex flex-wrap items-center gap-3">
                  {s.promotionalSendingEnabled
                    ? <ActionButton action={setPromotionalSendingAction.bind(null, false)} variant="secondary" pendingLabel="Switching off…">Switch promotional sending OFF</ActionButton>
                    : <ActionButton action={setPromotionalSendingAction.bind(null, true)} variant="danger" pendingLabel="Switching on…"
                        confirm={`Switch promotional sending ON?\n\n${target.allMock ? "No live provider is connected, so nothing real will be sent yet." : "Real marketing messages may be delivered to opted-in members."}\n\nOnly the owner can change this.`}>Switch promotional sending ON</ActionButton>}
                </div>
              ) : <p className="text-sm text-muted">Only the organization owner can change this switch.</p>}
            </div>
          </Card>
        </div>
      </FlashProvider>
    </>
  );
}
