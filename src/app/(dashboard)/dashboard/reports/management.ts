import type { StaffContext } from "@/lib/context";
import type { ReportPeriod } from "@/modules/reporting/exports";
import { inOrder } from "@/modules/loyalty/admin";
import { loadOverview } from "@/modules/reporting/overview";
import { campaignReportRows } from "@/modules/reporting/revenue";

/**
 * Data for the printable weekly / monthly management views: the existing overview metrics
 * plus the per-campaign results table. For a finished period every "now" is the period end, so a
 * report for last month never includes this month's activity.
 */
export async function loadManagementReport(ctx: StaffContext, period: ReportPeriod) {
  const now = ctx.now < period.to ? ctx.now : period.to;
  const scope = ctx.locationScope;
  return ctx.run(async (tx) => {
    const [overview, campaigns] = await inOrder([
      () => loadOverview(tx, { organizationId: ctx.org.id, from: period.from, to: period.to, now, locationIds: scope }),
      () => campaignReportRows(tx, { organizationId: ctx.org.id, from: period.from, to: now, studios: scope }),
    ]);
    return { overview, campaigns };
  });
}

export type ManagementData = Awaited<ReturnType<typeof loadManagementReport>>;
