import { staffContext } from "@/lib/context";
import { parseFilters } from "@/components/dashboard/filter-bar";
import { Card, EmptyState, Notice, PageHeader, num } from "@/components/shared/ui";
import { ClassFilters, WINDOW_DAYS, type ClassQuery } from "@/components/classes/class-filters";
import { ClassTable } from "@/components/classes/class-table";
import { Pager } from "@/components/members/pager";
import { loadOccupancyConfig } from "@/modules/occupancy/service";
import { classBadges, classList, loadFilterOptions } from "@/modules/reporting/studio";
import { buildWeekGrids } from "@/modules/reporting/week-grid";
import { WeekFillGrid } from "@/components/classes/week-fill-grid";

export const metadata = { title: "Classes" };

const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

export default async function ClassesPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const sp = await searchParams;

  const options = await ctx.run((tx) => loadFilterOptions(tx, ctx.org.id));
  const f = parseFilters(sp, { studios: options.studios.map((s) => s.id), instructors: options.instructors.map((i) => i.id), classTypes: options.classTypes.map((t) => t.id) });
  const daysRaw = Number(first(sp.days));
  const query: ClassQuery = {
    when: first(sp.when) === "past" ? "past" : "upcoming",
    days: (WINDOW_DAYS as readonly number[]).includes(daysRaw) ? daysRaw : 7,
    studio: f.studio, instructor: f.instructor, classType: f.classType, canceled: first(sp.canceled) === "1",
  };
  const scope = f.studio ? [f.studio] : ctx.locationScope;

  const { list, cfg } = await ctx.run(async (tx) => ({
    cfg: (await loadOccupancyConfig(tx, ctx.org.id)).cfg,
    list: await classList(tx, {
      organizationId: ctx.org.id, now: ctx.now, direction: query.when, days: query.days, locationIds: scope,
      instructorId: f.instructor, classTypeId: f.classType, includeCanceled: query.canceled,
    }),
  }));
  const grids = query.when === "upcoming" ? buildWeekGrids(list.items, cfg, ctx.org.tz, ctx.now, Math.min(query.days, 14)) : [];
  const quiet = query.when === "upcoming" ? list.items.filter((c) => classBadges(c, cfg).some((b) => b.key === "quiet")).length : 0;
  // 50 per page: a studio group runs ~250 classes a week and one unbroken table is unusable.
  const PAGE_SIZE = 50;
  const total = list.items.length;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const page = Math.min(pageCount, Math.max(1, Math.floor(Number(first(sp.page))) || 1));
  const visible = list.items.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
  const pagerParams: Record<string, string | undefined> = {
    when: query.when, days: String(query.days), studio: query.studio, instructor: query.instructor, classType: query.classType, canceled: query.canceled ? "1" : undefined,
  };

  return (
    <>
      <PageHeader title="Classes"
        subtitle={query.when === "upcoming"
          ? `Next ${query.days === 1 ? "24 hours" : `${query.days} days`}, soonest first. Fill is confirmed reservations ÷ bookable spots.`
          : `Last ${query.days === 1 ? "24 hours" : `${query.days} days`}, most recent first. Attendance is verified check-ins.`} />
      <ClassFilters query={query} studios={options.studios} instructors={options.instructors} classTypes={options.classTypes} />

      {list.items.length === 0 ? (
        <EmptyState title={`No ${query.when} classes match`}>Try a longer window or clear a filter. Canceled classes are hidden unless you include them.</EmptyState>
      ) : (
        <div className="space-y-4">
          <p className="text-muted" aria-live="polite">
            {num(list.items.length)} class{list.items.length === 1 ? "" : "es"}{list.truncated ? "+" : ""}
            {query.when === "upcoming" && quiet > 0 ? ` · ${num(quiet)} quiet` : ""}
          </p>
          {list.truncated && <Notice tone="info">Showing the first {num(list.items.length)} classes. Narrow the window or add a filter to see the rest.</Notice>}
          {grids.length > 0 && (
            <Card title="Week at a glance">
              <p className="mb-3 text-[15px] text-muted">Each cell is one start time: dots are spots, filled when reserved. Amber cells are quiet classes (the same rule that drafts a quiet-class campaign). Select a cell to open the class.</p>
              <div className="space-y-3">
                {grids.map((g, i) => (
                  <details key={g.locationId} open={i === 0 || grids.length === 1} className="rounded-xl border border-line">
                    <summary className="flex min-h-12 cursor-pointer flex-wrap items-center gap-x-3 px-4 py-2 font-bold">
                      {g.name}
                      <span className="text-sm font-normal text-muted">{num(g.classes)} classes{g.quiet > 0 ? ` · ${num(g.quiet)} quiet` : ""}</span>
                    </summary>
                    <div className="px-2 pb-3"><WeekFillGrid grid={g} /></div>
                  </details>
                ))}
              </div>
            </Card>
          )}
          <ClassTable items={visible} cfg={cfg} tz={ctx.org.tz} mode={query.when} />
          <Pager basePath="/dashboard/classes" params={pagerParams} page={page} pageCount={pageCount} total={total} pageSize={PAGE_SIZE} />
          <p className="text-muted">
            Quiet = below {Math.round(cfg.lowOccupancyThreshold * 100)}% reserved with at least {cfg.minOpenSpots} spots open, flagged within {Math.max(...cfg.evaluateHoursBefore)} hours of the start (earlier classes are naturally under-booked). Nearly full = at or above the {Math.round(cfg.targetOccupancy * 100)}% target.
            Both thresholds are set for your organization. &quot;Typical for slot&quot; is the same studio, weekday and start hour over the previous weeks.
          </p>
        </div>
      )}
    </>
  );
}
