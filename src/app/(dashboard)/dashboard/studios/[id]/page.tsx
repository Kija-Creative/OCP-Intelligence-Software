import Link from "next/link";
import { notFound } from "next/navigation";
import { parseRange, staffContext } from "@/lib/context";
import { hasPermission } from "@/lib/auth/permissions";
import { parseFilters } from "@/components/dashboard/filter-bar";
import { Badge, ButtonLink, Card, EmptyState, Heatmap, Notice, PageHeader, Stat, num, pct, tableClass } from "@/components/shared/ui";
import { BreakdownTable, DistributionBars, OccupancyBars } from "@/components/reports/breakdown";
import { StudioCampaigns } from "@/components/reports/campaign-effect";
import { StudioDetailFilters } from "@/components/reports/studio-filters";
import { WeeklyTrendChart } from "@/components/reports/weekly-trend-chart";
import { fmtDateTime, fmtDuration, fmtHours, fmtPct } from "@/components/reports/format";
import { occupancyBy, occupancyHeatmap, occupancyOverview, loadOccupancyConfig, type GroupRow } from "@/modules/occupancy/service";
import { classBadges, classList, leadTimeBuckets, loadFilterOptions, studioCampaigns, weeklyTrend } from "@/modules/reporting/studio";
import { UUID_RE } from "@/modules/reporting/members";
import { addDays } from "@/lib/time";

export const metadata = { title: "Studio performance" };

/** The trend always spans this many whole weeks, whatever the date-range filter says. */
const TREND_WEEKS = 12;
const DAY_ORDER = [1, 2, 3, 4, 5, 6, 0]; // Monday first

export default async function StudioPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await staffContext("reports.view");
  const { id } = await params;
  if (!UUID_RE.test(id)) notFound();
  const sp = await searchParams;
  const range = parseRange(sp.range, ctx.now);

  const options = await ctx.run((tx) => loadFilterOptions(tx, ctx.org.id));
  // Row-level security hides studios this person is not assigned to, so they are simply "not found".
  const studio = options.studios.find((s) => s.id === id);
  if (!studio) notFound();
  const f = parseFilters(sp, { studios: [id], instructors: options.instructors.map((i) => i.id), classTypes: options.classTypes.map((t) => t.id) });

  const base = { organizationId: ctx.org.id, from: range.from, to: range.to, now: ctx.now, locationIds: [id], instructorId: f.instructor, classTypeId: f.classType, membershipType: f.membership };
  const d = await ctx.run(async (tx) => ({
    cfg: (await loadOccupancyConfig(tx, ctx.org.id)).cfg,
    overview: await occupancyOverview(tx, base),
    heat: await occupancyHeatmap(tx, base),
    byHour: await occupancyBy(tx, base, "hour"),
    byDay: await occupancyBy(tx, base, "weekday"),
    byInstructor: await occupancyBy(tx, base, "instructor"),
    byType: await occupancyBy(tx, base, "class_type"),
    lead: await leadTimeBuckets(tx, base),
    trend: await weeklyTrend(tx, { ...base, from: addDays(ctx.now, -7 * TREND_WEEKS) }),
    upcoming: await classList(tx, { organizationId: ctx.org.id, now: ctx.now, direction: "upcoming", days: 7, locationIds: [id], instructorId: f.instructor, classTypeId: f.classType }),
    campaigns: await studioCampaigns(tx, { organizationId: ctx.org.id, locationId: id }),
  }));
  const o = d.overview;
  const quiet = d.upcoming.items.filter((c) => classBadges(c, d.cfg).some((b) => b.key === "quiet"));
  const canDraft = hasPermission(ctx.session.role, "campaigns.manage");

  // The occupancy module returns weekday/hour groups unordered; present Monday-first and chronological.
  const byDay: GroupRow[] = DAY_ORDER.map((dow) => d.byDay.find((r) => r.key === String(dow))).filter((r): r is GroupRow => Boolean(r));
  const byHour: GroupRow[] = [...d.byHour].sort((a, b) => Number(a.key) - Number(b.key));

  return (
    <>
      <PageHeader title={studio.name} subtitle={`${range.label}. Utilisation uses bookable capacity and excludes canceled classes.`}
        actions={<ButtonLink href={`/dashboard/studios?range=${range.days}`} variant="secondary">All studios</ButtonLink>} />
      <StudioDetailFilters range={range.days} instructor={f.instructor} instructors={options.instructors} classType={f.classType} classTypes={options.classTypes} membership={f.membership} />

      {o.totalClasses === 0 ? (
        <EmptyState title="No classes match these filters">Try a wider date range or remove the instructor, class type or membership filter.</EmptyState>
      ) : (
        <div className="space-y-8">
          <section aria-labelledby="kpis" className="space-y-3">
            <h2 id="kpis" className="sr-only">Summary</h2>
            <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
              <Stat label="Reserved occupancy" value={pct(o.reservedOccupancy)} hint={`Confirmed reservations ÷ bookable spots, ${num(o.totalClasses - o.canceledClasses)} classes (${num(o.canceledClasses)} canceled excluded)`} />
              <Stat label="Attended occupancy" value={o.completedClasses ? pct(o.attendedOccupancy) : "–"} hint={`Verified check-ins ÷ bookable spots, ${num(o.completedClasses)} held classes`} />
              <Stat label="Attendance vs reservation" value={o.completedClasses ? pct(o.attendanceToReservationRatio) : "–"} hint="Check-ins ÷ confirmed reservations on held classes" />
              <Stat label="Open spots ahead" value={num(o.availableSpotsUpcoming)} hint={`${num(o.confirmedUpcoming)} of ${num(o.bookableCapacityUpcoming)} upcoming spots reserved`} />
            </div>
            <div className="grid gap-4 sm:grid-cols-3">
              <Stat label="Cancellation rate" value={pct(o.cancellationRate, 1)} hint="Canceled ÷ (confirmed + canceled)" />
              <Stat label="No-show rate" value={pct(o.noShowRate, 1)} hint="No-shows ÷ (check-ins + no-shows)" />
              <Stat label="Typical booking lead" value={d.lead.medianHours === null ? "–" : fmtDuration(d.lead.medianHours)} hint="Median, booking to class start, held classes" />
            </div>
          </section>

          <Card title="Weekly occupancy trend">
            {d.trend.length === 0 ? <EmptyState title="No held classes in the last 12 weeks" /> : (
              <WeeklyTrendChart
                caption={`Pooled occupancy of held classes per week over the last ${TREND_WEEKS} weeks (instructor, class type and membership filters apply; the date range does not).`}
                data={d.trend.map((t) => ({ weekStart: t.weekStart, classes: t.classes, reserved: Math.round(t.reserved * 1000) / 10, attended: Math.round(t.attended * 1000) / 10, partial: t.partial }))}
              />
            )}
          </Card>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="Reserved occupancy by weekday and hour"><Heatmap cells={d.heat} metric="reserved" /></Card>
            <Card title="Attended occupancy by weekday and hour"><Heatmap cells={d.heat} metric="attended" /></Card>
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="By hour of day"><OccupancyBars rows={byHour} labelHeader="Start hour" caption="Occupancy by class start hour" /></Card>
            <Card title="By day of week"><OccupancyBars rows={byDay} labelHeader="Day" caption="Occupancy by day of the week" /></Card>
          </div>

          <div className="grid gap-6 lg:grid-cols-2">
            <Card title="Instructor performance"><BreakdownTable rows={d.byInstructor} labelHeader="Instructor" caption="Performance by instructor" /></Card>
            <Card title="Class type performance"><BreakdownTable rows={d.byType} labelHeader="Class type" caption="Performance by class type" /></Card>
          </div>

          <Card title="Booking lead time">
            {d.lead.total === 0 ? <p className="text-muted">No confirmed reservations on held classes in this range.</p> : (
              <div className="space-y-3">
                <DistributionBars buckets={d.lead.buckets} noun="reservations" />
                <p className="text-muted">{num(d.lead.total)} confirmed reservations on held classes. Upcoming classes are left out because late bookers have not booked yet.</p>
              </div>
            )}
          </Card>

          <Card title="Upcoming quiet classes (next 7 days)" padded={false}
            action={<Link className="font-semibold text-brand underline" href={`/dashboard/classes?studio=${id}`}>All classes</Link>}>
            {quiet.length === 0 ? (
              <div className="p-5"><EmptyState title="No quiet classes ahead">Nothing in the next 7 days is below the low-occupancy threshold ({pct(d.cfg.lowOccupancyThreshold)}) with at least {d.cfg.minOpenSpots} spots open.</EmptyState></div>
            ) : (
              <div className={tableClass.wrap + " border-0"}>
                <table className={tableClass.table}>
                  <caption className="sr-only">Upcoming classes below the low-occupancy threshold</caption>
                  <thead><tr>{["Class", "Starts", "Reserved", "Typical for this slot", canDraft ? "Action" : ""].filter(Boolean).map((h) => <th key={h} scope="col" className={tableClass.th}>{h}</th>)}</tr></thead>
                  <tbody>
                    {quiet.map((c) => (
                      <tr key={c.classId}>
                        <td className={tableClass.td}><Link className="font-semibold text-brand underline" href={`/dashboard/classes/${c.classId}`}>{c.className}</Link><div className="text-sm text-muted">{c.instructorName ?? "No instructor"}</div></td>
                        <td className={tableClass.td}>{fmtDateTime(c.startsAt, ctx.org.tz)}<div className="text-sm text-muted">{fmtHours(c.hoursUntil)}</div></td>
                        <td className={tableClass.td}><span className="font-bold tabular-nums">{c.confirmed}/{c.bookableCapacity}</span> <Badge tone="warn">{pct(c.fillPct)}</Badge></td>
                        <td className={tableClass.td}>{fmtPct(c.historicalFillPct)}</td>
                        {canDraft && <td className={tableClass.td}><Link className="font-semibold text-brand underline" href={`/dashboard/campaigns/new?classId=${c.classId}`}>Draft campaign</Link></td>}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </Card>

          <section aria-labelledby="camps" className="space-y-3">
            <h2 id="camps" className="text-xl font-extrabold uppercase text-brand">Campaign effectiveness</h2>
            <StudioCampaigns campaigns={d.campaigns} />
          </section>

          <Notice tone="info">Heatmap and breakdown figures only include classes that have been held. Reserved and attended occupancy are different measures: a reservation is not attendance.</Notice>
        </div>
      )}
    </>
  );
}
