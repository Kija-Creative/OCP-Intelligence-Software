import { staffContext } from "@/lib/context";
import { ErrorState, Notice } from "@/components/shared/ui";
import { ManagementReport } from "@/components/loyalty/staff/management-report";
import { ReportToolbar } from "@/components/loyalty/staff/report-toolbar";
import { monthlyWindow } from "@/modules/reporting/exports";
import { loadManagementReport, type ManagementData } from "../management";

export const metadata = { title: "Monthly report" };

export default async function MonthlyReportPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const sp = await searchParams;
  const raw = Array.isArray(sp.month) ? sp.month[0] : sp.month;
  const asked = monthlyWindow(raw, ctx.now, ctx.org.tz);
  const period = "error" in asked ? monthlyWindow(undefined, ctx.now, ctx.org.tz) : asked;
  if ("error" in period) throw new Error(period.error); // unreachable: the current month is always valid

  let data: ManagementData | null = null;
  try {
    data = await loadManagementReport(ctx, period);
  } catch {
    data = null;
  }
  const currentMonth = new Intl.DateTimeFormat("en-CA", { timeZone: ctx.org.tz, year: "numeric", month: "2-digit" }).format(ctx.now);
  return (
    <>
      <ReportToolbar kind="monthly" value={period.startDate.slice(0, 7)} max={currentMonth} />
      {"error" in asked && <div className="no-print mb-4"><Notice tone="warn" title="Showing the current month">{asked.error}</Notice></div>}
      {data ? (
        <ManagementReport kind="Monthly" period={period} data={data} orgName={ctx.org.name} tz={ctx.org.tz} generatedAt={ctx.now} demo={ctx.isDemoData} studioScoped={Boolean(ctx.locationScope)} />
      ) : (
        <ErrorState title="The report could not load">Please refresh the page.</ErrorState>
      )}
    </>
  );
}
