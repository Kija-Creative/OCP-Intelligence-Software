import type { Queryable } from "@/lib/database/types";
import { loadOccupancyConfig, reservedOccupancy, type GroupRow, type HeatCell, type OccupancyFilters } from "@/modules/occupancy/service";
import type { OccupancyConfig } from "@/config/defaults";
import { campaignResults, type CampaignResults } from "@/modules/attribution/service";
import { addDays, localParts, startOfLocalWeek } from "@/lib/time";

/**
 * Studio analytics that sit on top of the occupancy module: per-studio summaries, the weekly
 * occupancy trend, booking lead-time distribution, a filterable class list and a single-class
 * investigation. Definitions match `occupancy/service.ts` exactly (bookable capacity in every
 * denominator, canceled classes never counted) so numbers agree across pages.
 *
 * Every function takes a `Queryable`; pages pass the staff transaction (`ctx.run`) so row-level
 * security applies, and studio-restricted roles can only ever see their own studios' classes.
 */

// ---------------------------------------------------------------------------
// Filter option lists (names for the dropdowns)
// ---------------------------------------------------------------------------

export interface NamedOption { id: string; name: string }

export async function loadFilterOptions(q: Queryable, organizationId: string): Promise<{ studios: NamedOption[]; instructors: NamedOption[]; classTypes: NamedOption[] }> {
  const studios = await q.query<NamedOption>("select id, name from locations where organization_id = $1 and is_active order by name", [organizationId]);
  const instructors = await q.query<NamedOption>("select id, name from instructors where organization_id = $1 and is_active order by name", [organizationId]);
  const classTypes = await q.query<NamedOption>("select id, name from class_types where organization_id = $1 order by name", [organizationId]);
  return { studios: studios.rows, instructors: instructors.rows, classTypes: classTypes.rows };
}

// ---------------------------------------------------------------------------
// Shared SQL: per-class facts restricted to the filters
// ---------------------------------------------------------------------------

/**
 * Appends the filter parameters and returns the `cs` CTE (one row per class).
 *
 * Counts come from per-class LATERAL subqueries (index lookups on reservations(class_id, ...) and
 * attendance_events(class_id)) instead of joining reservations to attendance and grouping: on the
 * demo dataset (3k classes, 18k reservations) that is ~50 ms instead of 5-15 s, and the result is
 * identical (see the parity tests against `occupancyOverview` / `occupancyBy`).
 */
function classFactsCte(f: OccupancyFilters, tz: string, params: unknown[]): string {
  const p = (v: unknown) => (params.push(v), `$${params.length}`);
  const where = [
    `c.organization_id = ${p(f.organizationId)}`,
    `c.starts_at >= ${p(f.from.toISOString())}::timestamptz`,
    `c.starts_at < ${p(f.to.toISOString())}::timestamptz`,
  ];
  if (f.locationIds?.length) where.push(`c.location_id = any(${p(f.locationIds)}::uuid[])`);
  if (f.instructorId) where.push(`c.instructor_id = ${p(f.instructorId)}`);
  if (f.classTypeId) where.push(`c.class_type_id = ${p(f.classTypeId)}`);
  // The membership filter narrows which reservations count, never which classes exist.
  const membR = f.membershipType ? ` and r.payment_type = ${p(f.membershipType)}` : "";
  const attFrom = f.membershipType
    ? `attendance_events a join reservations rr on rr.id = a.reservation_id and rr.payment_type = $${params.length}`
    : "attendance_events a";
  const tzp = p(tz);
  return `cs as (
    select c.id as class_id, c.location_id, c.class_type_id, c.instructor_id, c.starts_at, c.status, c.bookable_capacity as bookable,
           extract(dow from c.starts_at at time zone ${tzp})::int as dow,
           extract(hour from c.starts_at at time zone ${tzp})::int as hour,
           date_trunc('week', c.starts_at at time zone ${tzp})::date::text as week_start,
           rs.confirmed, rs.canceled, att.attended, att.no_show
      from classes c
      left join lateral (
           select (count(*) filter (where r.status = 'confirmed'))::int as confirmed,
                  (count(*) filter (where r.status in ('canceled', 'late_canceled')))::int as canceled
             from reservations r where r.class_id = c.id${membR}) rs on true
      left join lateral (
           select (count(*) filter (where a.status = 'checked_in'))::int as attended, (count(*) filter (where a.status = 'no_show'))::int as no_show
             from ${attFrom} where a.class_id = c.id and a.reservation_id is not null) att on true
     where ${where.join(" and ")}
  )`;
}

const safeRate = (num: number, den: number) => (den > 0 ? num / den : 0);

// ---------------------------------------------------------------------------
// Studio summaries (one row per studio, single query)
// ---------------------------------------------------------------------------

export interface StudioSummary {
  locationId: string;
  name: string;
  /** Classes held (completed, not canceled). */
  classesHeld: number;
  classesUpcoming: number;
  classesCanceled: number;
  /** Pooled confirmed reservations / bookable capacity, non-canceled classes in range. */
  reservedOccupancy: number;
  /** Pooled verified check-ins / bookable capacity, held classes only. */
  attendedOccupancy: number;
  openSpotsAhead: number;
  bookableAhead: number;
  confirmedAhead: number;
  cancellationRate: number;
  noShowRate: number;
}

/** Studio-level summary matching `occupancyOverview` for each studio, computed in one pass. */
export async function studioSummaries(q: Queryable, f: OccupancyFilters): Promise<StudioSummary[]> {
  const { tz } = await loadOccupancyConfig(q, f.organizationId);
  const params: unknown[] = [];
  const cte = classFactsCte(f, tz, params);
  const now = `$${params.push(f.now.toISOString())}::timestamptz`;
  const orgP = `$${params.push(f.organizationId)}`;
  const locP = `$${params.push(f.locationIds?.length ? f.locationIds : null)}::uuid[]`;
  const { rows } = await q.query<Record<string, string | number>>(
    `with ${cte}
     select l.id as location_id, l.name,
            (count(cs.class_id) filter (where cs.status <> 'canceled' and cs.starts_at < ${now}))::int as held,
            (count(cs.class_id) filter (where cs.status <> 'canceled' and cs.starts_at >= ${now}))::int as upcoming,
            (count(cs.class_id) filter (where cs.status = 'canceled'))::int as canceled_classes,
            coalesce(sum(cs.confirmed) filter (where cs.status <> 'canceled'), 0)::int as confirmed_all,
            coalesce(sum(cs.bookable) filter (where cs.status <> 'canceled'), 0)::int as bookable_all,
            coalesce(sum(cs.attended) filter (where cs.status <> 'canceled' and cs.starts_at < ${now}), 0)::int as attended_done,
            coalesce(sum(cs.no_show) filter (where cs.status <> 'canceled' and cs.starts_at < ${now}), 0)::int as noshow_done,
            coalesce(sum(cs.bookable) filter (where cs.status <> 'canceled' and cs.starts_at < ${now}), 0)::int as bookable_done,
            coalesce(sum(cs.bookable) filter (where cs.status = 'scheduled' and cs.starts_at >= ${now}), 0)::int as bookable_up,
            coalesce(sum(cs.confirmed) filter (where cs.status = 'scheduled' and cs.starts_at >= ${now}), 0)::int as confirmed_up,
            coalesce(sum(cs.canceled) filter (where cs.status <> 'canceled'), 0)::int as canceled_res
       from locations l
       left join cs on cs.location_id = l.id
      where l.organization_id = ${orgP} and l.is_active and (${locP} is null or l.id = any(${locP}))
      group by l.id, l.name
      order by l.name`, params);
  return rows.map((r) => {
    const n = (k: string) => Number(r[k]);
    return {
      locationId: String(r.location_id), name: String(r.name),
      classesHeld: n("held"), classesUpcoming: n("upcoming"), classesCanceled: n("canceled_classes"),
      reservedOccupancy: reservedOccupancy(n("confirmed_all"), n("bookable_all")),
      attendedOccupancy: reservedOccupancy(n("attended_done"), n("bookable_done")),
      openSpotsAhead: Math.max(0, n("bookable_up") - n("confirmed_up")), bookableAhead: n("bookable_up"), confirmedAhead: n("confirmed_up"),
      cancellationRate: safeRate(n("canceled_res"), n("confirmed_all") + n("canceled_res")),
      noShowRate: safeRate(n("noshow_done"), n("attended_done") + n("noshow_done")),
    };
  });
}

// ---------------------------------------------------------------------------
// Weekly occupancy trend
// ---------------------------------------------------------------------------

export interface TrendPoint {
  /** Local (organization time zone) Monday of the week, YYYY-MM-DD. */
  weekStart: string;
  classes: number;
  reserved: number; // 0-1 pooled, held classes
  attended: number; // 0-1 pooled, held classes
  /** The current week: only the classes held so far are included. */
  partial: boolean;
}

/**
 * Pooled reserved and attended occupancy per local week for HELD (completed, not canceled) classes.
 * Only held classes are used so every week is measured the same way (reservations on upcoming
 * classes are still filling). `from` is snapped back to the start of its local week so the first
 * bucket is a whole week; the week containing `now` is flagged `partial`.
 */
export async function weeklyTrend(q: Queryable, f: OccupancyFilters): Promise<TrendPoint[]> {
  const { tz } = await loadOccupancyConfig(q, f.organizationId);
  const scoped: OccupancyFilters = { ...f, from: startOfLocalWeek(f.from, tz), to: f.now };
  const params: unknown[] = [];
  const cte = classFactsCte(scoped, tz, params);
  const { rows } = await q.query<{ week_start: string; classes: number; confirmed: number; attended: number; bookable: number }>(
    `with ${cte}
     select week_start, count(*)::int as classes, coalesce(sum(confirmed), 0)::int as confirmed,
            coalesce(sum(attended), 0)::int as attended, coalesce(sum(bookable), 0)::int as bookable
       from cs where status <> 'canceled'
      group by week_start order by week_start`, params);
  const thisWeek = new Intl.DateTimeFormat("en-CA", { timeZone: tz }).format(startOfLocalWeek(f.now, tz));
  return rows.map((r) => ({
    weekStart: r.week_start, classes: r.classes, reserved: reservedOccupancy(r.confirmed, r.bookable),
    attended: reservedOccupancy(r.attended, r.bookable), partial: r.week_start === thisWeek,
  }));
}

// ---------------------------------------------------------------------------
// Studio performance: overview, heatmap and breakdowns from one pass over the classes
// ---------------------------------------------------------------------------

export interface StudioOverview {
  totalClasses: number;
  canceledClasses: number;
  completedClasses: number;
  upcomingClasses: number;
  reservedOccupancy: number;
  attendedOccupancy: number;
  availableSpotsUpcoming: number;
  bookableCapacityUpcoming: number;
  confirmedUpcoming: number;
  cancellationRate: number;
  noShowRate: number;
  attendanceToReservationRatio: number;
}

export interface StudioAnalytics {
  overview: StudioOverview;
  heatmap: HeatCell[];
  byHour: GroupRow[];
  byWeekday: GroupRow[];
  byInstructor: GroupRow[];
  byClassType: GroupRow[];
}

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/**
 * Everything the studio performance page needs besides the trend and lead time, computed from one
 * per-class CTE. Definitions and output shapes match `occupancyOverview`, `occupancyHeatmap` and
 * `occupancyBy` (held, non-canceled classes for the breakdowns; bookable capacity in every
 * denominator); tests assert that equality. Weekday and hour groups are returned in numeric order
 * (the occupancy module does not sort them), instructor and class type groups by reserved
 * occupancy, highest first.
 */
export async function studioAnalytics(q: Queryable, f: OccupancyFilters): Promise<StudioAnalytics> {
  const { tz } = await loadOccupancyConfig(q, f.organizationId);
  const params: unknown[] = [];
  const cte = classFactsCte(f, tz, params);
  const now = `$${params.push(f.now.toISOString())}::timestamptz`;
  const ov = await q.query<Record<string, number>>(
    `with ${cte}
     select count(*)::int total, (count(*) filter (where status = 'canceled'))::int canceled,
            (count(*) filter (where status <> 'canceled' and starts_at < ${now}))::int completed,
            (count(*) filter (where status <> 'canceled' and starts_at >= ${now}))::int upcoming,
            coalesce(sum(confirmed) filter (where status <> 'canceled'), 0)::int confirmed_all,
            coalesce(sum(bookable) filter (where status <> 'canceled'), 0)::int bookable_all,
            coalesce(sum(attended) filter (where status <> 'canceled' and starts_at < ${now}), 0)::int attended_done,
            coalesce(sum(no_show) filter (where status <> 'canceled' and starts_at < ${now}), 0)::int noshow_done,
            coalesce(sum(bookable) filter (where status <> 'canceled' and starts_at < ${now}), 0)::int bookable_done,
            coalesce(sum(confirmed) filter (where status <> 'canceled' and starts_at < ${now}), 0)::int confirmed_done,
            coalesce(sum(bookable) filter (where status = 'scheduled' and starts_at >= ${now}), 0)::int bookable_up,
            coalesce(sum(confirmed) filter (where status = 'scheduled' and starts_at >= ${now}), 0)::int confirmed_up,
            coalesce(sum(canceled) filter (where status <> 'canceled'), 0)::int canceled_res
       from cs`, params);
  const r = ov.rows[0];

  // grouping() bit mask (dow=8, hour=4, instructor=2, class type=1; a set bit = column NOT in the grouping set)
  const agg = await q.query<{
    g: number; dow: number | null; hour: number | null; instructor_id: string | null; class_type_id: string | null;
    classes: number; confirmed: number; attended: number; no_show: number; bookable: number; canceled: number;
  }>(
    `with ${cte}
     select grouping(dow, hour, instructor_id, class_type_id)::int as g, dow, hour, instructor_id, class_type_id,
            count(*)::int as classes, coalesce(sum(confirmed), 0)::int as confirmed, coalesce(sum(attended), 0)::int as attended,
            coalesce(sum(no_show), 0)::int as no_show, coalesce(sum(bookable), 0)::int as bookable, coalesce(sum(canceled), 0)::int as canceled
       from cs where status <> 'canceled' and starts_at < ${now}
      group by grouping sets ((dow, hour), (hour), (dow), (instructor_id), (class_type_id))`, params);
  const names = new Map<string, string>();
  for (const t of ["instructors", "class_types"] as const) {
    const rows = await q.query<{ id: string; name: string }>(`select id, name from ${t} where organization_id = $1`, [f.organizationId]);
    for (const n of rows.rows) names.set(n.id, n.name);
  }

  type Agg = (typeof agg.rows)[number];
  const toGroup = (a: Agg, key: string, label: string): GroupRow => ({
    key, label, classes: a.classes, reserved: reservedOccupancy(a.confirmed, a.bookable), attended: reservedOccupancy(a.attended, a.bookable),
    cancellationRate: safeRate(a.canceled, a.confirmed + a.canceled), noShowRate: safeRate(a.no_show, a.attended + a.no_show),
  });
  const set = (g: number) => agg.rows.filter((a) => a.g === g);
  const byReserved = (x: GroupRow, y: GroupRow) => y.reserved - x.reserved;
  const attendedDen = r.attended_done + r.noshow_done;
  return {
    overview: {
      totalClasses: r.total, canceledClasses: r.canceled, completedClasses: r.completed, upcomingClasses: r.upcoming,
      reservedOccupancy: reservedOccupancy(r.confirmed_all, r.bookable_all), attendedOccupancy: reservedOccupancy(r.attended_done, r.bookable_done),
      availableSpotsUpcoming: Math.max(0, r.bookable_up - r.confirmed_up), bookableCapacityUpcoming: r.bookable_up, confirmedUpcoming: r.confirmed_up,
      cancellationRate: safeRate(r.canceled_res, r.confirmed_all + r.canceled_res), noShowRate: safeRate(r.noshow_done, attendedDen),
      attendanceToReservationRatio: safeRate(r.attended_done, r.confirmed_done),
    },
    heatmap: set(3).map((a) => ({ dow: a.dow as number, hour: a.hour as number, classes: a.classes, reserved: reservedOccupancy(a.confirmed, a.bookable), attended: reservedOccupancy(a.attended, a.bookable) }))
      .sort((x, y) => x.dow - y.dow || x.hour - y.hour),
    byHour: set(11).sort((x, y) => (x.hour as number) - (y.hour as number)).map((a) => toGroup(a, String(a.hour), `${String(a.hour).padStart(2, "0")}:00`)),
    byWeekday: set(7).sort((x, y) => (x.dow as number) - (y.dow as number)).map((a) => toGroup(a, String(a.dow), WEEKDAY_NAMES[a.dow as number])),
    byInstructor: set(13).map((a) => toGroup(a, a.instructor_id ?? "none", a.instructor_id ? (names.get(a.instructor_id) ?? "Unassigned") : "Unassigned")).sort(byReserved),
    byClassType: set(14).map((a) => toGroup(a, a.class_type_id ?? "none", a.class_type_id ? (names.get(a.class_type_id) ?? "Unspecified") : "Unspecified")).sort(byReserved),
  };
}

// ---------------------------------------------------------------------------
// Booking lead time
// ---------------------------------------------------------------------------

interface BucketDef { key: string; label: string }

/** Boundaries in hours (booking to class start). Bucket i covers [edge[i-1], edge[i]); bucket 0 is "before 0". */
const LEAD_EDGES = [0, 3, 12, 24, 48, 96, 168];
const LEAD_BUCKETS: BucketDef[] = [
  { key: "after_start", label: "After class start" },
  { key: "lt_3h", label: "Under 3 h" },
  { key: "3_12h", label: "3 to 12 h" },
  { key: "12_24h", label: "12 to 24 h" },
  { key: "1_2d", label: "1 to 2 days" },
  { key: "2_4d", label: "2 to 4 days" },
  { key: "4_7d", label: "4 to 7 days" },
  { key: "7d_plus", label: "7 days or more" },
];

export interface BucketCount { key: string; label: string; count: number; share: number }

function fillBuckets(defs: BucketDef[], counts: Map<number, number>): { buckets: BucketCount[]; total: number } {
  const total = [...counts.values()].reduce((s, n) => s + n, 0);
  return { total, buckets: defs.map((d, i) => ({ ...d, count: counts.get(i) ?? 0, share: safeRate(counts.get(i) ?? 0, total) })) };
}

export interface LeadTimeDistribution { buckets: BucketCount[]; total: number; medianHours: number | null }

/**
 * How far ahead members book: confirmed reservations on HELD classes, bucketed by hours between
 * booking and class start. Upcoming classes are excluded because late bookers have not booked yet,
 * which would bias the distribution towards long lead times.
 */
export async function leadTimeBuckets(q: Queryable, f: OccupancyFilters): Promise<LeadTimeDistribution> {
  const params: unknown[] = [];
  const p = (v: unknown) => (params.push(v), `$${params.length}`);
  const where = [
    `c.organization_id = ${p(f.organizationId)}`, `r.organization_id = c.organization_id`,
    `c.starts_at >= ${p(f.from.toISOString())}::timestamptz`, `c.starts_at < ${p(f.to.toISOString())}::timestamptz`,
    `c.starts_at < ${p(f.now.toISOString())}::timestamptz`, `c.status <> 'canceled'`, `r.status = 'confirmed'`,
  ];
  if (f.locationIds?.length) where.push(`c.location_id = any(${p(f.locationIds)}::uuid[])`);
  if (f.instructorId) where.push(`c.instructor_id = ${p(f.instructorId)}`);
  if (f.classTypeId) where.push(`c.class_type_id = ${p(f.classTypeId)}`);
  if (f.membershipType) where.push(`r.payment_type = ${p(f.membershipType)}`);
  const edges = p(LEAD_EDGES);
  const { rows } = await q.query<{ b: number | null; n: number; median: number | null }>(
    `with x as (
        select extract(epoch from (c.starts_at - r.booked_at)) / 3600.0 as h
          from reservations r join classes c on c.id = r.class_id
         where ${where.join(" and ")}
     )
     select width_bucket(h::float8, ${edges}::float8[])::int as b, count(*)::int as n, null::float8 as median from x group by 1
     union all
     select null, 0, (percentile_cont(0.5) within group (order by h))::float8 from x`, params);
  const counts = new Map<number, number>();
  let median: number | null = null;
  for (const r of rows) {
    if (r.b === null) median = r.median === null ? null : Math.round(r.median * 10) / 10;
    else counts.set(r.b, r.n);
  }
  return { ...fillBuckets(LEAD_BUCKETS, counts), medianHours: median };
}

// ---------------------------------------------------------------------------
// Class list (upcoming or past) with live fill and slot history
// ---------------------------------------------------------------------------

export interface ClassListItem {
  classId: string;
  locationId: string;
  locationName: string;
  className: string;
  classTypeId: string | null;
  instructorId: string | null;
  instructorName: string | null;
  startsAt: Date;
  /** Negative once the class has started. */
  hoursUntil: number;
  capacity: number;
  bookableCapacity: number;
  confirmed: number;
  waitlisted: number;
  remaining: number;
  fillPct: number; // 0-1 reserved occupancy
  /** Same studio, weekday and start hour over the weeks before this class (held classes, pooled). */
  historicalFillPct: number | null;
  /** Reservations canceled in the 24 h before max(now, start) bounded by the class start. */
  recentCancellations: number;
  canceledReservations: number;
  attended: number;
  noShow: number;
  status: string;
}

export interface ClassListInput {
  organizationId: string;
  now: Date;
  direction: "upcoming" | "past";
  /** Window size: next `days` days (upcoming) or last `days` days (past). */
  days: number;
  locationIds?: string[];
  instructorId?: string;
  classTypeId?: string;
  historyWeeks?: number;
  includeCanceled?: boolean;
  limit?: number;
}

export async function classList(q: Queryable, input: ClassListInput): Promise<{ items: ClassListItem[]; truncated: boolean }> {
  const { tz } = await loadOccupancyConfig(q, input.organizationId);
  const limit = input.limit ?? 300;
  const weeks = input.historyWeeks ?? 8;
  const from = input.direction === "upcoming" ? input.now : addDays(input.now, -input.days);
  const to = input.direction === "upcoming" ? addDays(input.now, input.days) : input.now;
  const histFloor = addDays(from, -7 * weeks);
  const params: unknown[] = [];
  const p = (v: unknown) => (params.push(v), `$${params.length}`);
  const org = p(input.organizationId), tzp = p(tz), now = `${p(input.now.toISOString())}::timestamptz`;
  const loc = p(input.locationIds?.length ? input.locationIds : null);
  const w = p(weeks);
  const hf = `${p(histFloor.toISOString())}::timestamptz`;
  const filters: string[] = [];
  if (input.instructorId) filters.push(`and c.instructor_id = ${p(input.instructorId)}`);
  if (input.classTypeId) filters.push(`and c.class_type_id = ${p(input.classTypeId)}`);
  const f = p(from.toISOString()), t = p(to.toISOString());
  const incl = p(input.includeCanceled ?? false);
  const lim = p(limit + 1);
  const slotStart = `least(${now}, c.starts_at)`;
  const { rows } = await q.query<{
    class_id: string; location_id: string; location_name: string; class_name: string | null; class_type_id: string | null;
    instructor_id: string | null; instructor_name: string | null; starts_at: Date; capacity: number; bookable: number; status: string;
    confirmed: number; waitlisted: number; canceled_res: number; recent_cancels: number; attended: number; no_show: number; hist: number | null;
  }>(
    `with h as (
        select c.location_id, c.starts_at, c.bookable_capacity::float8 as cap,
               extract(dow from c.starts_at at time zone ${tzp})::int as dow, extract(hour from c.starts_at at time zone ${tzp})::int as hr,
               (select count(*) from reservations r where r.class_id = c.id and r.status = 'confirmed')::float8 as conf
          from classes c
         where c.organization_id = ${org} and c.status = 'completed' and c.starts_at >= ${hf} and c.starts_at < ${now}
           and (${loc}::uuid[] is null or c.location_id = any(${loc}::uuid[]))
     )
     select c.id as class_id, c.location_id, l.name as location_name, ct.name as class_name, c.class_type_id, c.instructor_id, i.name as instructor_name,
            c.starts_at, c.capacity, c.bookable_capacity as bookable, c.status,
            rs.confirmed, rs.waitlisted, rs.canceled_res, rs.recent_cancels, att.attended, att.no_show,
            (select sum(h.conf) / nullif(sum(h.cap), 0) from h
              where h.location_id = c.location_id
                and h.dow = extract(dow from c.starts_at at time zone ${tzp})::int and h.hr = extract(hour from c.starts_at at time zone ${tzp})::int
                and h.starts_at < ${slotStart} and h.starts_at >= ${slotStart} - make_interval(weeks => ${w})) as hist
       from classes c
       join locations l on l.id = c.location_id
       left join class_types ct on ct.id = c.class_type_id
       left join instructors i on i.id = c.instructor_id
       left join lateral (
            select (count(*) filter (where r.status = 'confirmed'))::int as confirmed,
                   (count(*) filter (where r.status = 'waitlisted'))::int as waitlisted,
                   (count(*) filter (where r.status in ('canceled', 'late_canceled')))::int as canceled_res,
                   (count(*) filter (where r.status in ('canceled', 'late_canceled') and r.canceled_at > ${slotStart} - interval '24 hours'))::int as recent_cancels
              from reservations r where r.class_id = c.id) rs on true
       left join lateral (
            select (count(*) filter (where a.status = 'checked_in'))::int as attended, (count(*) filter (where a.status = 'no_show'))::int as no_show
              from attendance_events a where a.class_id = c.id) att on true
      where c.organization_id = ${org} and c.starts_at >= ${f}::timestamptz and c.starts_at < ${t}::timestamptz
        and (${loc}::uuid[] is null or c.location_id = any(${loc}::uuid[]))
        ${filters.join(" ")} and (${incl}::boolean or c.status <> 'canceled')
      order by c.starts_at ${input.direction === "upcoming" ? "asc" : "desc"}, l.name, c.id
      limit ${lim}`, params);
  const items = rows.slice(0, limit).map((r) => ({
    classId: r.class_id, locationId: r.location_id, locationName: r.location_name, className: r.class_name ?? "Class",
    classTypeId: r.class_type_id, instructorId: r.instructor_id, instructorName: r.instructor_name, startsAt: r.starts_at,
    hoursUntil: Math.round(((r.starts_at.getTime() - input.now.getTime()) / 3_600_000) * 10) / 10,
    capacity: r.capacity, bookableCapacity: r.bookable, confirmed: r.confirmed, waitlisted: r.waitlisted,
    remaining: Math.max(0, r.bookable - r.confirmed), fillPct: reservedOccupancy(r.confirmed, r.bookable),
    historicalFillPct: r.hist, recentCancellations: r.recent_cancels, canceledReservations: r.canceled_res,
    attended: r.attended, noShow: r.no_show, status: r.status,
  }));
  return { items, truncated: rows.length > limit };
}

export interface ClassBadge { key: "canceled" | "quiet" | "nearly_full" | "full"; label: string; tone: "bad" | "warn" | "good" | "info" }

/**
 * Badges derived from the organization's own occupancy configuration (never hardcoded):
 *  - Quiet: below `lowOccupancyThreshold` with at least `minOpenSpots` open (same rule as the quiet-class campaign engine).
 *  - Nearly full: at or above `targetOccupancy` and still spots left.
 */
export function classBadges(
  c: Pick<ClassListItem, "status" | "fillPct" | "remaining" | "bookableCapacity"> & Partial<Pick<ClassListItem, "hoursUntil">>,
  cfg: OccupancyConfig,
): ClassBadge[] {
  if (c.status === "canceled") return [{ key: "canceled", label: "Canceled", tone: "bad" }];
  if (c.status !== "scheduled") return [];
  const out: ClassBadge[] = [];
  // "Quiet" is only meaningful inside the evaluation window: a class five days out is naturally under-booked,
  // and calling it quiet would flag nearly everything. The campaign engine uses the same window.
  const evaluationWindowHours = Math.max(...(cfg.evaluateHoursBefore.length ? cfg.evaluateHoursBefore : [24]));
  const inWindow = c.hoursUntil === undefined || c.hoursUntil <= evaluationWindowHours;
  if (c.bookableCapacity > 0 && c.remaining === 0) out.push({ key: "full", label: "Full", tone: "good" });
  else if (c.bookableCapacity > 0 && c.fillPct >= cfg.targetOccupancy) out.push({ key: "nearly_full", label: "Nearly full", tone: "info" });
  else if (inWindow && c.fillPct < cfg.lowOccupancyThreshold && c.remaining >= cfg.minOpenSpots) out.push({ key: "quiet", label: "Quiet", tone: "warn" });
  return out;
}

// ---------------------------------------------------------------------------
// Single-class investigation
// ---------------------------------------------------------------------------

const CANCEL_EDGES = [0, 3, 12, 24, 48];
const CANCEL_BUCKETS: BucketDef[] = [
  { key: "after_start", label: "After class start" },
  { key: "lt_3h", label: "Under 3 h before" },
  { key: "3_12h", label: "3 to 12 h before" },
  { key: "12_24h", label: "12 to 24 h before" },
  { key: "24_48h", label: "24 to 48 h before" },
  { key: "48h_plus", label: "More than 48 h before" },
];

export interface RosterRow {
  memberId: string;
  /** Null when the caller is not allowed to see member identities. */
  firstName: string | null;
  lastName: string | null;
  status: string;
  bookedAt: Date;
  canceledAt: Date | null;
  paymentType: string;
  attendance: "checked_in" | "no_show" | null;
  attendanceVerified: boolean | null;
}

export interface SlotHistoryClass { classId: string; startsAt: Date; bookable: number; confirmed: number; attended: number; noShow: number }

export interface ClassInvestigation {
  classId: string;
  locationId: string;
  locationName: string;
  className: string;
  instructorName: string | null;
  status: string;
  startsAt: Date;
  endsAt: Date;
  hoursUntil: number;
  capacity: number;
  bookableCapacity: number;
  heldSpots: number;
  waitlistCount: number;
  reservations: { confirmed: number; waitlisted: number; canceled: number; lateCanceled: number };
  attendance: { checkedIn: number; checkedInVerified: number; noShow: number; notRecorded: number };
  fillPct: number;
  attendedPct: number;
  cancellationTiming: { buckets: BucketCount[]; unknownTiming: number; total: number };
  history: {
    weeks: number;
    classes: number;
    reservedOccupancy: number | null;
    attendedOccupancy: number | null;
    recent: SlotHistoryClass[];
  };
  roster: RosterRow[];
  bookingUrl: string | null;
}

export async function classInvestigation(
  q: Queryable,
  input: { organizationId: string; classId: string; now: Date; historyWeeks?: number; includeRoster: boolean },
): Promise<ClassInvestigation | null> {
  const org = input.organizationId;
  const { tz } = await loadOccupancyConfig(q, org);
  const weeks = input.historyWeeks ?? 8;
  const head = await q.query<{
    id: string; location_id: string; location_name: string; class_name: string | null; instructor_name: string | null; status: string;
    starts_at: Date; ends_at: Date; capacity: number; bookable: number; waitlist_count: number; booking_url: string | null;
    confirmed: number; waitlisted: number; canceled: number; late_canceled: number; checked_in: number; checked_in_verified: number;
    no_show: number; unrecorded: number;
  }>(
    `select c.id, c.location_id, l.name as location_name, ct.name as class_name, i.name as instructor_name, c.status, c.starts_at, c.ends_at,
            c.capacity, c.bookable_capacity as bookable, c.waitlist_count, c.booking_url,
            rs.confirmed, rs.waitlisted, rs.canceled, rs.late_canceled,
            att.checked_in, att.checked_in_verified, att.no_show,
            (select count(*)::int from reservations r where r.class_id = c.id and r.status = 'confirmed'
                and not exists (select 1 from attendance_events a where a.reservation_id = r.id)) as unrecorded
       from classes c
       join locations l on l.id = c.location_id
       left join class_types ct on ct.id = c.class_type_id
       left join instructors i on i.id = c.instructor_id
       left join lateral (
            select (count(*) filter (where r.status = 'confirmed'))::int as confirmed, (count(*) filter (where r.status = 'waitlisted'))::int as waitlisted,
                   (count(*) filter (where r.status = 'canceled'))::int as canceled, (count(*) filter (where r.status = 'late_canceled'))::int as late_canceled
              from reservations r where r.class_id = c.id) rs on true
       left join lateral (
            select (count(*) filter (where a.status = 'checked_in'))::int as checked_in,
                   (count(*) filter (where a.status = 'checked_in' and a.verified))::int as checked_in_verified,
                   (count(*) filter (where a.status = 'no_show'))::int as no_show
              from attendance_events a where a.class_id = c.id) att on true
      where c.id = $1 and c.organization_id = $2`, [input.classId, org]);
  const c = head.rows[0];
  if (!c) return null;

  const timing = await q.query<{ b: number | null; n: number }>(
    `select width_bucket(extract(epoch from (c.starts_at - r.canceled_at)) / 3600.0, $3::float8[])::int as b, count(*)::int as n
       from reservations r join classes c on c.id = r.class_id
      where r.class_id = $1 and r.organization_id = $2 and r.status in ('canceled', 'late_canceled') and r.canceled_at is not null
      group by 1`, [input.classId, org, CANCEL_EDGES]);
  const unknownTiming = (await q.query<{ n: number }>(
    "select count(*)::int as n from reservations where class_id = $1 and organization_id = $2 and status in ('canceled', 'late_canceled') and canceled_at is null",
    [input.classId, org])).rows[0].n;
  const timingCounts = new Map<number, number>();
  for (const r of timing.rows) if (r.b !== null) timingCounts.set(r.b, r.n);
  const filled = fillBuckets(CANCEL_BUCKETS, timingCounts);

  // Same studio / weekday / start hour in the weeks before this class (or before now for a future class).
  const slot = localParts(c.starts_at, tz);
  const ref = c.starts_at < input.now ? c.starts_at : input.now;
  const hist = await q.query<{ id: string; starts_at: Date; bookable: number; confirmed: number; attended: number; no_show: number }>(
    `select c.id, c.starts_at, c.bookable_capacity as bookable,
            (select count(*)::int from reservations r where r.class_id = c.id and r.status = 'confirmed') as confirmed,
            (select count(*)::int from attendance_events a where a.class_id = c.id and a.status = 'checked_in') as attended,
            (select count(*)::int from attendance_events a where a.class_id = c.id and a.status = 'no_show') as no_show
       from classes c
      where c.organization_id = $1 and c.location_id = $2 and c.status = 'completed' and c.id <> $3
        and extract(dow from c.starts_at at time zone $4)::int = $5 and extract(hour from c.starts_at at time zone $4)::int = $6
        and c.starts_at < $7::timestamptz and c.starts_at >= $7::timestamptz - make_interval(weeks => $8)
      order by c.starts_at desc`,
    [org, c.location_id, c.id, tz, slot.weekday, slot.hour, ref.toISOString(), weeks]);
  const hBookable = hist.rows.reduce((s, r) => s + r.bookable, 0);
  const slotHistory = hist.rows.map((r) => ({ classId: r.id, startsAt: r.starts_at, bookable: r.bookable, confirmed: r.confirmed, attended: r.attended, noShow: r.no_show }));

  let roster: RosterRow[] = [];
  if (input.includeRoster) {
    const r = await q.query<{
      member_id: string; first_name: string; last_name: string; status: string; booked_at: Date; canceled_at: Date | null;
      payment_type: string; att_status: "checked_in" | "no_show" | null; verified: boolean | null;
    }>(
      `select m.id as member_id, m.first_name, m.last_name, r.status, r.booked_at, r.canceled_at, r.payment_type, a.status as att_status, a.verified
         from reservations r
         join members m on m.id = r.member_id
         left join lateral (select status, verified from attendance_events a where a.reservation_id = r.id order by occurred_at desc limit 1) a on true
        where r.class_id = $1 and r.organization_id = $2
        order by case r.status when 'confirmed' then 1 when 'waitlisted' then 2 when 'late_canceled' then 3 else 4 end, m.last_name, m.first_name, m.id`,
      [input.classId, org]);
    roster = r.rows.map((x) => ({
      memberId: x.member_id, firstName: x.first_name, lastName: x.last_name, status: x.status, bookedAt: x.booked_at, canceledAt: x.canceled_at,
      paymentType: x.payment_type, attendance: x.att_status, attendanceVerified: x.verified,
    }));
  }

  return {
    classId: c.id, locationId: c.location_id, locationName: c.location_name, className: c.class_name ?? "Class", instructorName: c.instructor_name,
    status: c.status, startsAt: c.starts_at, endsAt: c.ends_at, hoursUntil: Math.round(((c.starts_at.getTime() - input.now.getTime()) / 3_600_000) * 10) / 10,
    capacity: c.capacity, bookableCapacity: c.bookable, heldSpots: Math.max(0, c.capacity - c.bookable), waitlistCount: c.waitlist_count,
    reservations: { confirmed: c.confirmed, waitlisted: c.waitlisted, canceled: c.canceled, lateCanceled: c.late_canceled },
    attendance: { checkedIn: c.checked_in, checkedInVerified: c.checked_in_verified, noShow: c.no_show, notRecorded: c.unrecorded },
    fillPct: reservedOccupancy(c.confirmed, c.bookable), attendedPct: reservedOccupancy(c.checked_in, c.bookable),
    cancellationTiming: { buckets: filled.buckets, unknownTiming, total: filled.total + unknownTiming },
    history: {
      weeks, classes: hist.rows.length,
      reservedOccupancy: hBookable > 0 ? reservedOccupancy(hist.rows.reduce((s, r) => s + r.confirmed, 0), hBookable) : null,
      attendedOccupancy: hBookable > 0 ? reservedOccupancy(hist.rows.reduce((s, r) => s + r.attended, 0), hBookable) : null,
      recent: slotHistory.slice(0, 8),
    },
    roster, bookingUrl: c.booking_url,
  };
}

// ---------------------------------------------------------------------------
// Campaign effectiveness for a studio
// ---------------------------------------------------------------------------

export interface StudioCampaign {
  id: string;
  name: string;
  objective: string;
  status: string;
  createdAt: Date;
  results: CampaignResults | null;
}

/**
 * The most recent campaigns that were actually run and that explicitly target this studio
 * (`campaigns.location_ids` contains it). Results come from `campaignResults` unchanged, so the
 * reliability flags and caveat wording are the ones the attribution module defines. Campaigns
 * with no studio targeting are not attributed to any single studio.
 */
export async function studioCampaigns(q: Queryable, input: { organizationId: string; locationId: string; limit?: number }): Promise<StudioCampaign[]> {
  const { rows } = await q.query<{ id: string; name: string; objective: string; status: string; created_at: Date }>(
    `select id, name, objective, status, created_at from campaigns
      where organization_id = $1 and $2::uuid = any(location_ids) and status in ('running', 'paused', 'completed')
      order by created_at desc, id limit $3`, [input.organizationId, input.locationId, input.limit ?? 5]);
  const out: StudioCampaign[] = [];
  for (const c of rows) {
    out.push({ id: c.id, name: c.name, objective: c.objective, status: c.status, createdAt: c.created_at,
      results: await campaignResults(q, { organizationId: input.organizationId, campaignId: c.id }) });
  }
  return out;
}
