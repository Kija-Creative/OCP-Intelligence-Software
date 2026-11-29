import Link from "next/link";
import { staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { Badge, Card, EmptyState, Meter, Notice, PageHeader, buttonClass, num, tableClass } from "@/components/shared/ui";
import { Pager } from "@/components/members/pager";
import { RiskFactorTable, RISK_DISCLAIMER, RiskBadge } from "@/components/members/risk-factors";
import { RiskRunForm } from "@/components/members/risk-run-form";
import {
  describeRiskFormula, loadRetentionSettings, RISK_CLASSES, RISK_LABELS, riskDistribution, riskHistory, riskList, UUID_RE,
} from "@/modules/reporting/members";
import { loadFilterOptions } from "@/modules/reporting/studio";
import type { RiskClass } from "@/modules/retention/scoring";
import { ScrollRegion } from "@/components/shared/scroll-region";

export const metadata = { title: "Retention" };

const ATTENTION: RiskClass[] = ["at_risk", "declining", "inactive"];
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const sel = "min-h-11 rounded-xl border border-[#9b968a] bg-white px-3 py-2 text-base";

export default async function RetentionPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const sp = await searchParams;
  const canRun = hasPermission(ctx.session.role, "campaigns.manage");
  const canSeeMembers = hasPermission(ctx.session.role, "members.view");

  const { dist, history, settings, options } = await ctx.run(async (tx) => ({
    dist: await riskDistribution(tx, ctx.org.id),
    history: await riskHistory(tx, ctx.org.id, 10),
    settings: await loadRetentionSettings(tx, ctx.org.id),
    options: await loadFilterOptions(tx, ctx.org.id),
  }));

  // URL values are validated against what this organization actually has.
  const riskParam = first(sp.risk);
  const classes: RiskClass[] = riskParam && (ATTENTION as string[]).includes(riskParam) ? [riskParam as RiskClass] : ATTENTION;
  const studioParam = first(sp.studio);
  const studio = studioParam && UUID_RE.test(studioParam) && options.studios.some((s) => s.id === studioParam) ? studioParam : undefined;
  const typeParam = first(sp.classType);
  const classType = typeParam && UUID_RE.test(typeParam) && options.classTypes.some((t) => t.id === typeParam) ? typeParam : undefined;
  const pageNum = Math.min(10_000, Math.max(1, Number.parseInt(first(sp.page) ?? "1", 10) || 1));
  const lookbackDays = settings.cfg.recentWindowDays + settings.cfg.baselineWindowDays;

  const list = await ctx.run((tx) => riskList(tx, {
    organizationId: ctx.org.id, now: ctx.now, classes, locationId: studio, classTypeId: classType, lookbackDays, includeNames: canSeeMembers, page: pageNum,
  }));
  const pageCount = Math.max(1, Math.ceil(list.total / list.pageSize));
  const cfg = settings.cfg;

  return (
    <>
      <PageHeader title="Retention" subtitle="Which members may be drifting away, and exactly why each one is flagged." />

      <div className="mb-6">
        <Notice tone="warn" title="An explainable heuristic, not a validated churn predictor">
          {RISK_DISCLAIMER} It has been tested on hand-built synthetic cases only. Treat every class below as a prompt to look, never as a forecast of who will leave.
        </Notice>
      </div>

      <div className="grid gap-6 lg:grid-cols-3">
        <Card title="Classification" className="lg:col-span-2" action={dist.evaluatedOn ? <Badge tone="info">Evaluated {dist.evaluatedOn}</Badge> : undefined}>
          {dist.total === 0 ? (
            <EmptyState title="Risk not evaluated yet">{canRun ? "Run the evaluation to score every member." : "Ask a manager or administrator to run the evaluation."}</EmptyState>
          ) : (
            <div className="space-y-3">
              {RISK_CLASSES.map((k) => (
                <div key={k} className="grid grid-cols-[9rem_1fr_3rem] items-center gap-3">
                  {ATTENTION.includes(k) ? (
                    <Link href={`/dashboard/retention?risk=${k}`} className="font-semibold text-brand underline">{RISK_LABELS[k]}</Link>
                  ) : <span className="font-semibold">{RISK_LABELS[k]}</span>}
                  <Meter value={dist.counts[k]} max={dist.total} label={`${RISK_LABELS[k]} members`} tone={k === "at_risk" ? "bad" : k === "declining" ? "accent" : "brand"} />
                  <span className="text-right font-bold tabular-nums">{num(dist.counts[k])}</span>
                </div>
              ))}
              <p className="text-muted">{num(dist.total)} members scored from their latest snapshot.</p>
            </div>
          )}
        </Card>

        <Card title="Run risk evaluation">
          <div className="space-y-3">
            <p className="text-muted">Recomputes every member&apos;s attendance profile and risk snapshot for today. Re-running on the same day overwrites that day&apos;s snapshot.</p>
            {canRun ? <RiskRunForm /> : <Notice tone="info">Running the evaluation needs the campaign management permission.</Notice>}
          </div>
        </Card>
      </div>

      <section aria-labelledby="attention" className="mt-8">
        <h2 id="attention" className="mb-3 text-xl font-extrabold uppercase text-brand">Members to look at</h2>
        <form method="get" aria-label="Retention filters" className="no-print mb-4 flex flex-wrap items-end gap-3 rounded-2xl border border-line bg-card p-4">
          <label className="flex flex-col text-sm font-semibold text-muted">Class
            <select name="risk" defaultValue={classes.length === 1 ? classes[0] : ""} className={sel}>
              <option value="">At risk, declining and inactive</option>
              {ATTENTION.map((c) => <option key={c} value={c}>{RISK_LABELS[c]}</option>)}
            </select>
          </label>
          <label className="flex flex-col text-sm font-semibold text-muted">Home studio
            <select name="studio" defaultValue={studio ?? ""} className={sel}>
              <option value="">All studios</option>
              {options.studios.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col text-sm font-semibold text-muted">Attended class type (last {lookbackDays} days)
            <select name="classType" defaultValue={classType ?? ""} className={sel}>
              <option value="">Any class type</option>
              {options.classTypes.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
            </select>
          </label>
          <button type="submit" className={buttonClass.primary}>Apply</button>
        </form>

        {!canSeeMembers && <div className="mb-4"><Notice tone="info">Member names are hidden because your role does not include member access. Factor breakdowns are shown.</Notice></div>}

        {list.rows.length === 0 ? (
          <EmptyState title={dist.total === 0 ? "No risk snapshots yet" : "No members match"}>
            {dist.total === 0 ? "Run the evaluation above to generate the first snapshot." : "Nobody in the latest snapshot matches these filters."}
          </EmptyState>
        ) : (
          <>
            <ScrollRegion className={tableClass.wrap}>
              <table className={tableClass.table + " min-w-[820px]"}>
                <caption className="sr-only">Members flagged by the latest risk evaluation, highest score first</caption>
                <thead><tr>{["Member", "Home studio", "Class", "Days since last class", "Why"].map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                <tbody>
                  {list.rows.map((r) => (
                    <tr key={r.memberId}>
                      <th scope="row" className={tableClass.td + " text-left font-normal"}>
                        {canSeeMembers && r.firstName !== null
                          ? <Link className="font-semibold text-brand underline" href={`/dashboard/members/${r.memberId}`}>{r.firstName} {r.lastName}</Link>
                          : <span className="font-semibold">Member {r.memberId.slice(0, 6)}</span>}
                        {r.excluded && <div><Badge tone="warn">Excluded from outreach</Badge></div>}
                      </th>
                      <td className={tableClass.td}>{r.studioName ?? "–"}</td>
                      <td className={tableClass.td}><RiskBadge classification={r.classification} score={r.score} /></td>
                      <td className={tableClass.td + " tabular-nums"}>{r.daysSinceLast ?? "–"}</td>
                      <td className={tableClass.td + " min-w-72"}>
                        <details>
                          <summary className="cursor-pointer font-semibold text-brand underline">Factor breakdown</summary>
                          <div className="mt-2"><RiskFactorTable factors={r.factors} score={r.score} /></div>
                        </details>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
            <Pager basePath="/dashboard/retention" params={{ risk: classes.length === 1 ? classes[0] : undefined, studio, classType }} page={pageNum} pageCount={pageCount} total={list.total} pageSize={list.pageSize} />
          </>
        )}
      </section>

      <div className="mt-8 grid gap-6 lg:grid-cols-2">
        <Card title="Classification history" padded={false}>
          {history.length === 0 ? <div className="p-5"><EmptyState title="No snapshots yet" /></div> : (
            <ScrollRegion className={tableClass.wrap + " border-0"}>
              <table className={tableClass.table + " min-w-[560px]"}>
                <caption className="sr-only">Members per classification on each evaluation date, newest first</caption>
                <thead><tr><th scope="col" className={tableClass.th}>Evaluated</th>{RISK_CLASSES.map((k) => <th key={k} scope="col" className={tableClass.th}>{RISK_LABELS[k]}</th>)}</tr></thead>
                <tbody>
                  {history.map((h) => (
                    <tr key={h.asOf}>
                      <th scope="row" className={tableClass.td + " text-left"}>{h.asOf}</th>
                      {RISK_CLASSES.map((k) => <td key={k} className={tableClass.td + " tabular-nums"}>{num(h.counts[k])}</td>)}
                    </tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
          )}
        </Card>

        <Card title="How the score works" action={<Badge tone={settings.usingDefaults ? "warn" : "info"} title={settings.usingDefaults ? "No organization overrides are saved" : "Values saved for this organization"}>{settings.usingDefaults ? "Demonstration defaults" : `Configured · rules v${cfg.version}`}</Badge>}>
          <div className="space-y-3">
            <ul className="list-disc space-y-2 pl-5">
              {describeRiskFormula(cfg).map((line) => <li key={line}>{line}</li>)}
            </ul>
            <ScrollRegion className={tableClass.wrap}>
              <table className={tableClass.table + " min-w-[420px]"}>
                <caption className="sr-only">Configured weights and thresholds</caption>
                <thead><tr><th scope="col" className={tableClass.th}>Setting</th><th scope="col" className={tableClass.th}>Value</th></tr></thead>
                <tbody>
                  {([
                    ["Weight: recency", cfg.weights.recency], ["Weight: decline", cfg.weights.cadenceDecline],
                    ["Weight: time away", cfg.weights.absoluteInactivity], ["Weight: cancellations", cfg.weights.cancellations],
                    ["Upcoming-booking credit (points)", cfg.upcomingBookingCredit], ["Declining at score", cfg.thresholds.declining],
                    ["At risk at score", cfg.thresholds.atRisk], ["Inactive after (days)", cfg.thresholds.inactiveDays],
                    ["Recent window (days)", cfg.recentWindowDays], ["Baseline window (days)", cfg.baselineWindowDays],
                  ] as [string, number][]).map(([k, v]) => (
                    <tr key={k}><th scope="row" className={tableClass.td + " text-left font-normal"}>{k}</th><td className={tableClass.td + " tabular-nums"}>{v}</td></tr>
                  ))}
                </tbody>
              </table>
            </ScrollRegion>
            <p className="text-muted">Weights and thresholds are stored per organization in settings and can be changed by an administrator. {settings.usingDefaults && "This organization has no saved overrides, so the built-in demonstration values apply; they are not universal rules."}</p>
          </div>
        </Card>
      </div>
    </>
  );
}
