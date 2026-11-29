import Link from "next/link";
import { notFound } from "next/navigation";
import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { Badge, ButtonLink, Card, EmptyState, Meter, Notice, PageHeader, Stat, num, tableClass } from "@/components/shared/ui";
import { AdjustStampsForm, ExclusionForm, ReverseEntryForm } from "@/components/members/action-forms";
import { RISK_DISCLAIMER, RiskBadge, RiskFactorTable } from "@/components/members/risk-factors";
import { fmtDate, fmtDateTime } from "@/components/reports/format";
import { loadMemberProfile, MEMBERSHIP_LABELS, UUID_RE } from "@/modules/reporting/members";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Member" };

const ENTRY_LABEL: Record<string, string> = { earn: "Class attended", bonus: "Bonus stamps", historical_credit: "Historical credit", adjustment: "Staff adjustment", reversal: "Reversal" };
const CONSENT_TONE = { opted_in: "good", opted_out: "bad", unknown: "neutral" } as const;

export default async function MemberProfilePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await staffContext("members.view");
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const p = await ctx.run((tx) => loadMemberProfile(tx, { organizationId: ctx.org.id, memberId: id, now: ctx.now }));
  if (!p) notFound();

  const role = ctx.session.role;
  const tz = ctx.org.tz;
  const canReports = hasPermission(role, "reports.view");
  const canExclude = hasPermission(role, "campaigns.manage");
  const canAdjust = hasPermission(role, "loyalty.adjust");
  const m = p.member;
  const card = p.card;

  return (
    <>
      <PageHeader
        title={`${m.firstName} ${m.lastName}`}
        subtitle={<>{m.studioName ? `Home studio: ${m.studioName}. ` : ""}{m.joinedAt ? `Member since ${fmtDate(m.joinedAt, tz)}. ` : ""}{m.email ? <span>{m.email}</span> : null}</>}
        actions={<ButtonLink href="/dashboard/members" variant="secondary">All members</ButtonLink>}
      />
      <div className="mb-6 flex flex-wrap gap-2">
        <Badge tone={m.status === "active" ? "good" : "neutral"}>{m.status}</Badge>
        {m.excluded && <Badge tone="warn" title="Excluded from automated outreach">Excluded from outreach</Badge>}
        {m.isDemo && <Badge tone="warn">DEMO MEMBER</Badge>}
        {p.risk && <RiskBadge classification={p.risk.classification} score={p.risk.score} />}
      </div>
      {m.excluded && (
        <div className="mb-6"><Notice tone="warn" title="Excluded from automated outreach">
          No campaign or automation will message this member. {m.exclusionReason ? `Reason on record: ${m.exclusionReason}` : "No reason is on record."}
        </Notice></div>
      )}
      {ctx.locationScope && <div className="mb-6"><Notice tone="info">Attendance and bookings below only include classes at your assigned studios.</Notice></div>}
      {!canReports && <div className="mb-6"><Notice tone="info" title="Limited view">Risk, membership and consent details are not available to your role.</Notice></div>}

      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Risk score" className="lg:col-span-2">
          {!canReports ? (
            <p className="text-muted">Not available to your role.</p>
          ) : !p.risk ? (
            <EmptyState title="Not scored yet">Risk is evaluated by the scheduled job, or on demand from the Retention page.</EmptyState>
          ) : (
            <div className="space-y-4">
              <div className="grid gap-4 sm:grid-cols-3">
                <Stat label="Score" value={p.risk.score} hint="0 to 100, higher means more attrition risk" />
                <Stat label="Class" value={<RiskBadge classification={p.risk.classification} />} hint={`Evaluated ${p.risk.asOf} (rules v${p.risk.configVersion})`} />
                <Stat label="Days since last class" value={p.risk.daysSinceLast ?? "–"} hint="Verified check-ins only" />
              </div>
              <RiskFactorTable factors={p.risk.factors} score={p.risk.score} />
              <Notice tone="warn" title="Not a validated churn predictor">{RISK_DISCLAIMER}</Notice>
              {p.riskHistory.length > 1 && (
                <details>
                  <summary className="cursor-pointer font-semibold text-brand underline">Earlier evaluations ({p.riskHistory.length - 1})</summary>
                  <ul className="mt-2 space-y-1">
                    {p.riskHistory.slice(1).map((h) => <li key={h.asOf}>{h.asOf}: <RiskBadge classification={h.classification} score={h.score} /></li>)}
                  </ul>
                </details>
              )}
            </div>
          )}
        </Card>

        <Card title="Loyalty card">
          {!p.account ? (
            <EmptyState title="Not enrolled">This member has not joined the loyalty program, so there are no stamps to adjust.</EmptyState>
          ) : !card ? (
            <Notice tone="warn">A loyalty account exists but there is no active program to show a card for.</Notice>
          ) : (
            <div className="space-y-4">
              <div>
                <div className="flex items-baseline justify-between"><span className="font-semibold">{card.programName}</span><span className="tabular-nums text-muted">Card {card.currentCycle}</span></div>
                <div className="mt-2"><Meter value={card.currentCycleStamps} max={card.cycleLength} label="Stamps on the current card" /></div>
                <p className="mt-1 text-sm text-muted">{card.currentCycleStamps} of {card.cycleLength} stamps on this card · {num(card.lifetimeStamps)} lifetime · {card.completedCycles} card(s) completed</p>
              </div>
              {card.nextReward && <p>Next reward: <strong>{card.nextReward.name}</strong> in {card.nextReward.stampsAway} stamp{card.nextReward.stampsAway === 1 ? "" : "s"}.</p>}
              <div>
                <h3 className="font-bold">Rewards</h3>
                {card.availableRewards.length === 0 && card.redeemedRewards.length === 0 ? <p className="text-muted">No rewards issued yet.</p> : (
                  <ul className="mt-1 space-y-1">
                    {card.availableRewards.map((r) => <li key={r.id}><Badge tone="good">Available</Badge> {r.name}{r.expiresAt ? <span className="text-sm text-muted"> · expires {fmtDate(r.expiresAt, tz)}</span> : null}</li>)}
                    {card.redeemedRewards.map((r) => <li key={r.id}><Badge>Redeemed</Badge> {r.name} <span className="text-sm text-muted">· {fmtDate(r.redeemedAt, tz)}</span></li>)}
                  </ul>
                )}
              </div>
            </div>
          )}
        </Card>

        <Card title="Membership and consent">
          <div className="space-y-4">
            {!canReports ? <p className="text-muted">Not available to your role.</p> : (
              <>
                {p.membership ? (
                  <dl className="grid grid-cols-[8rem_1fr] gap-y-1">
                    <dt className="text-muted">Type</dt><dd className="font-semibold">{MEMBERSHIP_LABELS[p.membership.type] ?? p.membership.type}{p.membership.planName ? ` · ${p.membership.planName}` : ""}</dd>
                    <dt className="text-muted">Status</dt><dd>{p.membership.status}</dd>
                    {p.membership.startedAt && <><dt className="text-muted">Started</dt><dd>{fmtDate(p.membership.startedAt, tz)}</dd></>}
                    {p.membership.endsAt && <><dt className="text-muted">Ends</dt><dd>{fmtDate(p.membership.endsAt, tz)}</dd></>}
                    {p.membership.creditsRemaining !== null && <><dt className="text-muted">Credits left</dt><dd>{p.membership.creditsRemaining}</dd></>}
                  </dl>
                ) : <p className="text-muted">No membership on record.</p>}
                <div>
                  <h3 className="font-bold">Communication consent (read-only)</h3>
                  {p.consents.length === 0 ? <p className="text-muted">No consent records.</p> : (
                    <ScrollRegion className={tableClass.wrap + " mt-1"}>
                      <table className={tableClass.table + " min-w-[420px]"}>
                        <caption className="sr-only">Consent status by channel and category</caption>
                        <thead><tr>{["Channel", "Category", "Status", "Source"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                        <tbody>
                          {p.consents.map((c) => (
                            <tr key={`${c.channel}:${c.category}`}>
                              <td className={tableClass.td}>{c.channel}</td><td className={tableClass.td}>{c.category}</td>
                              <td className={tableClass.td}><Badge tone={CONSENT_TONE[c.status as keyof typeof CONSENT_TONE] ?? "neutral"}>{c.status.replace("_", " ")}</Badge></td>
                              <td className={tableClass.td}>{c.source ?? "–"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollRegion>
                  )}
                  <p className="mt-1 text-sm text-muted">Members manage their own consent. A booking email address is not promotional consent: unknown means nothing is sent.</p>
                </div>
              </>
            )}
          </div>
        </Card>

        <Card title="Recent attendance (last 20)" padded={false} className="lg:col-span-2">
          {p.attendance.length === 0 ? <div className="p-5"><EmptyState title="No attendance recorded" /></div> : (
            <ScrollRegion className={tableClass.wrap + " border-0"}>
              <table className={tableClass.table}>
                <caption className="sr-only">Most recent attendance events</caption>
                <thead><tr>{["When", "Class", "Studio", "Instructor", "Result"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                <tbody>
                  {p.attendance.map((a) => (
                    <tr key={a.id}>
                      <td className={tableClass.td}>{fmtDateTime(a.occurredAt, tz)}</td>
                      <td className={tableClass.td}>{canReports ? <Link className="font-semibold text-brand underline" href={`/dashboard/classes/${a.classId}`}>{a.className}</Link> : a.className}</td>
                      <td className={tableClass.td}>{a.locationName}</td>
                      <td className={tableClass.td}>{a.instructorName ?? "–"}</td>
                      <td className={tableClass.td}>{a.status === "checked_in" ? <Badge tone={a.verified ? "good" : "warn"}>{a.verified ? "Checked in" : "Checked in (unverified)"}</Badge> : <Badge tone="bad">No-show</Badge>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}
        </Card>

        <Card title="Upcoming bookings" padded={false} className="lg:col-span-2">
          {p.upcoming.length === 0 ? <div className="p-5"><EmptyState title="Nothing booked ahead" /></div> : (
            <ScrollRegion className={tableClass.wrap + " border-0"}>
              <table className={tableClass.table}>
                <caption className="sr-only">Upcoming reservations</caption>
                <thead><tr>{["Starts", "Class", "Studio", "Booking"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                <tbody>
                  {p.upcoming.map((u) => (
                    <tr key={u.id}>
                      <td className={tableClass.td}>{fmtDateTime(u.startsAt, tz)}</td>
                      <td className={tableClass.td}>{canReports ? <Link className="font-semibold text-brand underline" href={`/dashboard/classes/${u.classId}`}>{u.className}</Link> : u.className}</td>
                      <td className={tableClass.td}>{u.locationName}</td>
                      <td className={tableClass.td}><Badge tone={u.status === "confirmed" ? "good" : "info"}>{u.status}</Badge></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}
        </Card>

        {p.account && (
          <Card title="Stamp ledger (latest 15)" className="lg:col-span-2" padded={false}>
            <ScrollRegion className={tableClass.wrap + " border-0"}>
              <table className={tableClass.table + " min-w-[760px]"}>
                <caption className="sr-only">Most recent loyalty ledger entries</caption>
                <thead><tr>{["When", "Entry", "Stamps", "Lifetime after", "Reason", canAdjust ? "Correction" : "Status"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                <tbody>
                  {p.ledger.map((l) => (
                    <tr key={l.id}>
                      <td className={tableClass.td}>{fmtDateTime(l.createdAt, tz)}</td>
                      <td className={tableClass.td}>{ENTRY_LABEL[l.entryType] ?? l.entryType}</td>
                      <td className={tableClass.td + " font-bold tabular-nums"}>{l.stamps > 0 ? `+${l.stamps}` : l.stamps}</td>
                      <td className={tableClass.td + " tabular-nums"}>{l.lifetimeAfter}</td>
                      <td className={tableClass.td}>{l.reason ?? "–"}</td>
                      <td className={tableClass.td}>
                        {l.reversed ? <Badge tone="neutral">Reversed</Badge>
                          : l.reversible && canAdjust ? (
                            <details>
                              <summary className="cursor-pointer font-semibold text-brand underline">Reverse</summary>
                              <ReverseEntryForm memberId={m.id} entryId={l.id} />
                            </details>
                          ) : l.entryType === "reversal" ? <Badge tone="neutral">Compensating entry</Badge> : "–"}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
            {p.ledger.length === 0 && <p className="p-5 text-muted">No ledger entries yet.</p>}
          </Card>
        )}

        <Card title="Staff actions" className="lg:col-span-2">
          <div className="grid gap-8 lg:grid-cols-2">
            <section aria-labelledby="act-exclude" className="space-y-2">
              <h3 id="act-exclude" className="text-lg font-bold">Automated outreach</h3>
              <p className="text-muted">
                {m.excluded ? "This member is excluded: automated campaigns skip them. This does not delete any data." : "Exclude this member from all automated campaigns and automations. This is administrative and does not delete any data."}
              </p>
              {canExclude ? <ExclusionForm memberId={m.id} excluded={m.excluded} /> : <Notice tone="info">Changing outreach exclusion needs the campaign management permission.</Notice>}
            </section>
            <section aria-labelledby="act-stamps" className="space-y-2">
              <h3 id="act-stamps" className="text-lg font-bold">Adjust stamps</h3>
              <p className="text-muted">Adds a compensating ledger entry; history is never edited. Reasons are required and audited.</p>
              {!canAdjust ? <Notice tone="info">Adjusting stamps needs the loyalty adjustment permission.</Notice>
                : !p.account ? <Notice tone="info">Enrol this member in the loyalty program before adjusting stamps.</Notice>
                : <AdjustStampsForm memberId={m.id} />}
            </section>
          </div>
        </Card>
      </div>
    </>
  );
}
