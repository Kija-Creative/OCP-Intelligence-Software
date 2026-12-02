import Link from "next/link";
import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { formatLocal } from "@/lib/time";
import type { JobType } from "@/lib/jobs/queue";
import { Badge, Card, EmptyState, ErrorState, Notice, PageHeader, num, pct, tableClass } from "@/components/shared/ui";
import { ActionButton, FlashProvider } from "@/components/campaigns/flash";
import { safeLoad } from "@/components/campaigns/safe-load";
import { loadFailedEvents, loadJobDashboard, recurringSchedule, type JobDisplayStatus, type JobView } from "@/modules/settings/automation";
import { loadSettings } from "@/modules/settings/service";
import { retryJobAction, runSchedulerAction } from "./actions";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Automations" };

const JOB_LABELS: Record<JobType, string> = {
  sync_upcoming_classes: "Sync upcoming classes", sync_recent_reservations: "Sync recent reservations", sync_attendance: "Sync attendance", sync_members: "Sync members",
  sync_purchases: "Sync purchases", reconcile_loyalty: "Reconcile loyalty stamps", evaluate_member_risk: "Evaluate member risk", evaluate_quiet_classes: "Find quiet classes (drafts campaigns)", evaluate_win_back: "Find lapsed members (drafts a win-back campaign)", evaluate_freed_spots: "Find freed spots (offers them for bonus stamps)",
  evaluate_intro_offers: "Evaluate intro offers", evaluate_referrals: "Evaluate referrals", process_campaign_queue: "Deliver queued campaign messages", update_wallet_passes: "Update wallet passes",
  reconcile_campaign_attribution: "Match bookings to campaigns", expire_rewards: "Expire rewards", generate_daily_metrics: "Snapshot occupancy",
};
const ALL_TYPES = Object.keys(JOB_LABELS) as JobType[];
const STATUS_TONE: Record<JobDisplayStatus, "good" | "warn" | "bad" | "info" | "neutral"> = { succeeded: "good", skipped: "warn", running: "info", queued: "neutral", retrying: "warn", failed: "bad", dead: "bad" };
const STATUS_TEXT: Record<JobDisplayStatus, string> = { succeeded: "Succeeded", skipped: "SKIPPED", running: "Running", queued: "Queued", retrying: "Retrying", failed: "Failed", dead: "Dead letter" };

const dur = (ms: number | null) => (ms === null ? "–" : ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const short = (id: string | null) => (id ? id.slice(0, 8) : "–");

function StatusBadge({ job }: { job: JobView }) {
  return <Badge tone={STATUS_TONE[job.status]} title={job.status === "skipped" ? "The job finished but did not do its work" : undefined}>{STATUS_TEXT[job.status]}</Badge>;
}

function JobNote({ job }: { job: JobView }) {
  if (job.skipReason) return <span><span className="font-semibold">Skipped, no work done:</span> {job.skipReason}</span>;
  if (job.lastError) return <span className="break-words text-bad">{job.lastError}</span>;
  return job.resultSummary ? <span className="text-muted">{job.resultSummary}</span> : <span className="text-muted">–</span>;
}

export default async function AutomationsPage() {
  const ctx = await staffContext("reports.view");
  const role = ctx.session.role;
  const canRun = hasPermission(role, "settings.manage");
  // Row-level security limits these tables; say so rather than showing a misleadingly empty page.
  const canReadJobs = ["owner", "org_admin", "studio_manager"].includes(role);
  const canReadFailed = ["owner", "org_admin"].includes(role);

  const data = await safeLoad("automations", () => ctx.run(async (tx) => ({
    settings: await loadSettings(tx, ctx.org.id),
    dash: canReadJobs ? await loadJobDashboard(tx, ctx.org.id) : null,
    failed: canReadFailed ? await loadFailedEvents(tx, ctx.org.id) : [],
  })));
  if (!data) return (<><PageHeader title="Automations" /><ErrorState title="Automations could not be loaded">Please reload the page.</ErrorState></>);
  const { settings, dash, failed } = data;
  const schedule = recurringSchedule();
  const scheduledTypes = new Set(schedule.map((s) => s.jobType));
  const unscheduled = ALL_TYPES.filter((t) => !scheduledTypes.has(t));
  const t = settings.retention;
  const o = settings.occupancy;
  const m = settings.messaging;
  const tz = ctx.org.tz;
  const stamp = (d: Date | null) => (d ? formatLocal(d, tz, { second: "2-digit" }) : "–");

  return (
    <>
      <PageHeader
        title="Automations"
        subtitle="Background jobs that sync, score, draft and deliver. A job that reports it was skipped is shown as SKIPPED: it did none of its work."
      />
      <FlashProvider>
        <div className="space-y-6">
          <Card title="Scheduler" action={canRun ? <ActionButton action={runSchedulerAction} pendingLabel="Running…" title="Schedules this organization's recurring jobs and runs the ones that are due">Run scheduler now</ActionButton> : undefined}>
            <p className="text-[15px]">The hosted scheduler calls the tick endpoint on a timer. “Run scheduler now” does the same thing for <strong>your organization only</strong>: it queues each recurring job once per time slot (pressing it twice in a slot does nothing new) and runs whatever is due. Any message delivery it triggers uses the providers shown on the Campaigns page.</p>
            {!canRun && <p className="mt-2 text-sm text-muted">Only owners and administrators can run the scheduler or retry jobs.</p>}
            {dash && <p className="mt-3 text-sm text-muted">Jobs on record: {["queued", "running", "succeeded", "failed", "dead"].map((s) => `${num(dash.counts[s] ?? 0)} ${s}`).join(" · ")}</p>}
          </Card>

          {!canReadJobs ? (
            <Notice tone="info" title="Job records are restricted">Your role can view reports, but job and failure records are limited to owners, administrators and studio managers.</Notice>
          ) : dash && (
            <>
              <Card title="Recurring jobs: latest run of each" padded={false}>
                <ScrollRegion className={tableClass.wrap + " border-0"}>
                  <table className={tableClass.table}>
                    <caption className="sr-only">Configured cadence and the latest run of each recurring job</caption>
                    <thead><tr>{["Job", "Cadence", "Latest run", "Attempts", "Duration", "Finished", "Detail"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                    <tbody>
                      {schedule.map((s) => {
                        const j = dash.latest.get(s.jobType);
                        return (
                          <tr key={s.jobType}>
                            <td className={tableClass.td}><span className="font-semibold">{JOB_LABELS[s.jobType]}</span><div className="text-sm text-muted"><code>{s.jobType}</code></div></td>
                            <td className={tableClass.td}>{s.cadence}</td>
                            <td className={tableClass.td}>{j ? <StatusBadge job={j} /> : <Badge tone="neutral">Never run</Badge>}</td>
                            <td className={tableClass.td + " tabular-nums"}>{j ? `${j.attempts}/${j.maxAttempts}` : "–"}</td>
                            <td className={tableClass.td + " tabular-nums"}>{j ? dur(j.durationMs) : "–"}</td>
                            <td className={tableClass.td}>{j ? stamp(j.finishedAt ?? j.startedAt) : "–"}</td>
                            <td className={tableClass.td}>{j ? <JobNote job={j} /> : <span className="text-muted">–</span>}</td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </ScrollRegion>
                {unscheduled.length > 0 && <p className="border-t border-line px-5 py-3 text-sm text-muted">Not on the recurring schedule in this build: {unscheduled.map((u) => JOB_LABELS[u]).join(", ")}.</p>}
              </Card>

              <Card title={`Dead-letter and failed jobs (${dash.dead.length})`}>
                {dash.dead.length === 0 ? (
                  <EmptyState title="No dead or failed jobs">A job moves here after it has used all of its attempts.</EmptyState>
                ) : (
                  <ScrollRegion className={tableClass.wrap}>
                    <table className={tableClass.table}>
                      <caption className="sr-only">Jobs that exhausted their attempts</caption>
                      <thead><tr>{["Job", "Status", "Attempts", "Last error", "Correlation", "When", ""].map((h, i) => <th key={`${h}${i}`} scope="col" className={tableClass.th}>{h || <span className="sr-only">Action</span>}</th>)}</tr></thead>
                      <tbody>
                        {dash.dead.map((j) => (
                          <tr key={j.id}>
                            <td className={tableClass.td}>{JOB_LABELS[j.jobType] ?? j.jobType}</td>
                            <td className={tableClass.td}><StatusBadge job={j} /></td>
                            <td className={tableClass.td + " tabular-nums"}>{j.attempts}/{j.maxAttempts}</td>
                            <td className={tableClass.td + " max-w-[28rem] break-words"}>{j.lastError ?? "–"}</td>
                            <td className={tableClass.td}><code title={j.correlationId ?? undefined}>{short(j.correlationId)}</code></td>
                            <td className={tableClass.td}>{stamp(j.finishedAt ?? j.createdAt)}</td>
                            <td className={tableClass.td}>{canRun ? <ActionButton action={retryJobAction.bind(null, j.id)} variant="secondary" pendingLabel="Retrying…">Retry</ActionButton> : null}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollRegion>
                )}
              </Card>

              <Card title="Recent jobs" padded={false}>
                {dash.recent.length === 0 ? (
                  <div className="p-5"><EmptyState title="No jobs have run yet">{canRun ? "Use “Run scheduler now” to queue and run the first set." : "An owner or administrator can run the scheduler."}</EmptyState></div>
                ) : (
                  <ScrollRegion className={tableClass.wrap + " border-0"}>
                    <table className={tableClass.table}>
                      <caption className="sr-only">The most recent jobs with status, attempts, duration and last error</caption>
                      <thead><tr>{["Job", "Status", "Attempts", "Duration", "Created", "Last error / detail", "Correlation"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                      <tbody>
                        {dash.recent.map((j) => (
                          <tr key={j.id}>
                            <td className={tableClass.td}>{JOB_LABELS[j.jobType] ?? j.jobType}</td>
                            <td className={tableClass.td}><StatusBadge job={j} /></td>
                            <td className={tableClass.td + " tabular-nums"}>{j.attempts}/{j.maxAttempts}</td>
                            <td className={tableClass.td + " tabular-nums"}>{dur(j.durationMs)}</td>
                            <td className={tableClass.td}>{stamp(j.createdAt)}</td>
                            <td className={tableClass.td + " max-w-[28rem] break-words"}><JobNote job={j} /></td>
                            <td className={tableClass.td}><code title={j.correlationId ?? undefined}>{short(j.correlationId)}</code></td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </ScrollRegion>
                )}
              </Card>

              {canReadFailed ? (
                <Card title={`Failed events (${failed.length})`} padded={false}>
                  {failed.length === 0 ? (
                    <div className="p-5"><EmptyState title="No failed events">Failures that exhaust their retries are recorded here for review. Event payloads are not shown because they can contain personal data.</EmptyState></div>
                  ) : (
                    <ScrollRegion className={tableClass.wrap + " border-0"}>
                      <table className={tableClass.table}>
                        <caption className="sr-only">Failed events recorded by the scheduler and webhooks</caption>
                        <thead><tr>{["Source", "Event", "Status", "Attempts", "Error", "Correlation", "Recorded"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                        <tbody>
                          {failed.map((f) => (
                            <tr key={f.id}>
                              <td className={tableClass.td}>{f.source}</td>
                              <td className={tableClass.td}>{f.eventType.replace(/_/g, " ")}</td>
                              <td className={tableClass.td}><Badge tone={f.status === "dead" ? "bad" : f.status === "retried" || f.status === "resolved" ? "good" : "warn"}>{f.status}</Badge></td>
                              <td className={tableClass.td + " tabular-nums"}>{f.attempts}</td>
                              <td className={tableClass.td + " max-w-[28rem] break-words"}>{f.error}</td>
                              <td className={tableClass.td}><code title={f.correlationId ?? undefined}>{short(f.correlationId)}</code></td>
                              <td className={tableClass.td}>{stamp(f.createdAt)}{f.resolvedAt ? <div className="text-sm text-muted">resolved {stamp(f.resolvedAt)}</div> : null}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </ScrollRegion>
                  )}
                </Card>
              ) : (
                <Notice tone="info" title="Failed events are restricted">The failed-event log is limited to owners and administrators.</Notice>
              )}
            </>
          )}

          <Card title="Rule thresholds in force" action={hasPermission(role, "settings.manage") ? <Link className="font-semibold text-brand underline" href="/dashboard/settings">Edit in Settings</Link> : undefined}>
            <p className="mb-3 text-sm text-muted">Read-only here. These are the values the jobs above are using right now.</p>
            <div className="grid gap-4 lg:grid-cols-3">
              <div>
                <h3 className="font-bold">Member risk <Badge tone="neutral">configuration v{t.version}</Badge></h3>
                <ul className="mt-1 space-y-0.5 text-[15px]">
                  <li>Declining from {t.thresholds.declining}, at risk from {t.thresholds.atRisk} (score 0 to 100)</li>
                  <li>Inactive after {t.thresholds.inactiveDays} days without attending</li>
                  <li>Recent window {t.recentWindowDays} days against a {t.baselineWindowDays}-day baseline</li>
                  <li>Needs {t.minHistoryClasses}+ classes of history; new-member period {t.newMemberDays} days</li>
                  <li>Weights: recency {pct(t.weights.recency)}, cadence decline {pct(t.weights.cadenceDecline)}, inactivity {pct(t.weights.absoluteInactivity)}, cancellations {pct(t.weights.cancellations)}</li>
                </ul>
              </div>
              <div>
                <h3 className="font-bold">Quiet-class detection</h3>
                <ul className="mt-1 space-y-0.5 text-[15px]">
                  <li>Quiet below {pct(o.lowOccupancyThreshold)} reserved; stop inviting at {pct(o.targetOccupancy)}</li>
                  <li>Evaluated {o.evaluateHoursBefore.join(" h and ")} h before class</li>
                  <li>Never within {o.minNoticeHours} h of the start; at least {o.minOpenSpots} open spots</li>
                  <li>Up to {o.maxRecipientsPerClass} invitations per class; suggested bonus {o.bonusMultiplier}x stamps</li>
                </ul>
              </div>
              <div>
                <h3 className="font-bold">Message delivery</h3>
                <ul className="mt-1 space-y-0.5 text-[15px]">
                  <li>Quiet hours {m.quietHours.start} to {m.quietHours.end} ({tz})</li>
                  <li>At most {m.promotionalMaxPer24h} marketing message per 24 h and {m.promotionalMaxPer7d} per 7 days</li>
                  <li>{m.contactCooldownHours} h cooldown between marketing messages</li>
                  <li>Links only to: {m.allowedLinkHosts.join(", ")}</li>
                </ul>
              </div>
            </div>
          </Card>
        </div>
      </FlashProvider>
    </>
  );
}
