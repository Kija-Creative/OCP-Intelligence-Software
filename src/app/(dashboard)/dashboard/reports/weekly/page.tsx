import { staffContext } from "@/lib/context";
import { ErrorState, Notice } from "@/components/shared/ui";
import { ManagementReport } from "@/components/loyalty/staff/management-report";
import { ReportToolbar } from "@/components/loyalty/staff/report-toolbar";
import { weeklyWindow } from "@/modules/reporting/exports";
import { loadManagementReport, type ManagementData } from "../management";

export const metadata = { title: "Weekly report" };

export default async function WeeklyReportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const sp = await searchParams;
  const raw = Array.isArray(sp.end) ? sp.end[0] : sp.end;
  const asked = weeklyWindow(raw, ctx.now, ctx.org.tz);
  const period = "error" in asked ? weeklyWindow(undefined, ctx.now, ctx.org.tz) : asked;
  if ("error" in period) throw new Error(period.error); // unreachable: today is always valid

  let data: ManagementData | null = null;
  try {
    data = await loadManagementReport(ctx, period);
  } catch {
    data = null;
  }
  return (
    <>
      <ReportToolbar kind="weekly" value={period.endDate} max={weeklyMax(ctx.now, ctx.org.tz)} />
      {"error" in asked && <div className="no-print mb-4"><Notice tone="warn" title="Showing the current week">{asked.error}</Notice></div>}
      {data ? (
        <ManagementReport kind="Weekly" period={period} data={data} orgName={ctx.org.name} tz={ctx.org.tz} generatedAt={ctx.now} demo={ctx.isDemoData} studioScoped={Boolean(ctx.locationScope)} />
      ) : (
        <ErrorState title="The report could not load">Please refresh the page.</ErrorState>
      )}
    </>
  );
}

function weeklyMax(now: Date, tz: string) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}
