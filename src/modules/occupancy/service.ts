import type { Queryable } from "@/lib/database/types";
import { DEFAULT_OCCUPANCY_CONFIG, mergeConfig, type OccupancyConfig } from "@/config/defaults";
import { addDays, addHours } from "@/lib/time";

/**
 * Occupancy analytics. Definitions (see BUSINESS_RULES.md):
 *   reserved occupancy  = active confirmed reservations / bookable capacity
 *   attended occupancy  = verified check-ins / bookable capacity (completed classes only)
 * Both are pooled ratios (sum of numerators over sum of denominators), so a 6-spot
 * class counts for less than a 12-spot class. Canceled classes never enter a denominator.
 */

export const reservedOccupancy = (confirmed: number, bookable: number) => (bookable > 0 ? confirmed / bookable : 0);
export const pct = (x: number) => Math.round(x * 1000) / 10;

export async function loadOccupancyConfig(q: Queryable, organizationId: string): Promise<{ cfg: OccupancyConfig; tz: string }> {
  const { rows } = await q.query<{ occupancy_config: unknown; timezone: string }>(
    "select occupancy_config, timezone from organization_settings where organization_id = $1", [organizationId]);
  return { cfg: mergeConfig(DEFAULT_OCCUPANCY_CONFIG, rows[0]?.occupancy_config), tz: rows[0]?.timezone ?? "America/Chicago" };
}

export interface OccupancyFilters {
  organizationId: string;
  from: Date;
  to: Date;
  /** The reference "now" splitting completed from upcoming classes. */
  now: Date;
  locationIds?: string[];
  instructorId?: string;
  classTypeId?: string;
  /** Restricts reservations to a payment/membership type (unlimited, class_pack, ...). */
  membershipType?: string;
}

/** Per-class facts CTE. Parameters are appended to `params`; returns the SQL fragment. */
function classStats(f: OccupancyFilters, tz: string, params: unknown[]): string {
  const p = (v: unknown) => (params.push(v), `$${params.length}`);
  const where = [
    `c.organization_id = ${p(f.organizationId)}`,
    `c.starts_at >= ${p(f.from.toISOString())}::timestamptz`,
    `c.starts_at < ${p(f.to.toISOString())}::timestamptz`,
  ];
  if (f.locationIds?.length) where.push(`c.location_id = any(${p(f.locationIds)}::uuid[])`);
  if (f.instructorId) where.push(`c.instructor_id = ${p(f.instructorId)}`);
  if (f.classTypeId) where.push(`c.class_type_id = ${p(f.classTypeId)}`);
  // Optional membership filter narrows which reservations count, not which classes exist.
  const memb = f.membershipType ? ` and r.payment_type = ${p(f.membershipType)}` : "";
  const membParam = params.length; // index of the membership parameter (when present), reused for attendance
  const tzp = p(tz);
  const attFrom = f.membershipType
    ? `attendance_events a join reservations rr on rr.id = a.reservation_id and rr.payment_type = $${membParam}`
    : "attendance_events a";
  // Per-class LATERAL subqueries (index lookups on reservations(class_id) / attendance_events(class_id)) instead of
  // joining reservations to attendance and grouping: ~50 ms instead of several seconds on a 3k-class / 18k-reservation
  // dataset, with identical results (parity-tested against the studio analytics queries).
  return `cs as (
    select c.id as class_id, c.location_id, c.class_type_id, c.instructor_id, c.starts_at, c.status, c.bookable_capacity as bookable,
           extract(dow from c.starts_at at time zone ${tzp})::int as dow,
           extract(hour from c.starts_at at time zone ${tzp})::int as hour,
           rs.confirmed, rs.waitlisted, rs.canceled, att.attended, att.no_show, rs.lead_hours
      from classes c
      left join lateral (
           select (count(*) filter (where r.status = 'confirmed'))::int as confirmed,
                  (count(*) filter (where r.status = 'waitlisted'))::int as waitlisted,
                  (count(*) filter (where r.status in ('canceled', 'late_canceled')))::int as canceled,
                  avg(extract(epoch from (c.starts_at - r.booked_at)) / 3600.0) filter (where r.status = 'confirmed') as lead_hours
             from reservations r where r.class_id = c.id${memb}) rs on true
      left join lateral (
           select (count(*) filter (where a.status = 'checked_in'))::int as attended,
                  (count(*) filter (where a.status = 'no_show'))::int as no_show
             from ${attFrom} where a.class_id = c.id and a.reservation_id is not null) att on true
     where ${where.join(" and ")}
  )`;
}

export interface OccupancyOverview {
  totalClasses: number;
  canceledClasses: number;
  completedClasses: number;
  upcomingClasses: number;
  reservedOccupancy: number; // 0-1, pooled, non-canceled classes in range
  attendedOccupancy: number; // 0-1, pooled, completed classes only
  availableSpotsUpcoming: number;
  bookableCapacityUpcoming: number;
  confirmedUpcoming: number;
  cancellationRate: number; // canceled reservations / (confirmed + canceled)
  noShowRate: number; // no-shows / (check-ins + no-shows)
  attendanceToReservationRatio: number; // check-ins / completed-class confirmed reservations
  avgLeadHours: number | null;
}

export async function occupancyOverview(db: Queryable, f: OccupancyFilters): Promise<OccupancyOverview> {
  const { tz } = await loadOccupancyConfig(db, f.organizationId);
  const params: unknown[] = [];
  const cte = classStats(f, tz, params);
  const now = `$${params.push(f.now.toISOString())}::timestamptz`;
  const { rows } = await db.query<Record<string, number | null>>(
    `with ${cte}
     select count(*)::int total, count(*) filter (where status = 'canceled')::int canceled,
            count(*) filter (where status <> 'canceled' and starts_at < ${now})::int completed,
            count(*) filter (where status <> 'canceled' and starts_at >= ${now})::int upcoming,
            coalesce(sum(confirmed) filter (where status <> 'canceled'), 0)::int confirmed_all,
            coalesce(sum(bookable) filter (where status <> 'canceled'), 0)::int bookable_all,
            coalesce(sum(attended) filter (where status <> 'canceled' and starts_at < ${now}), 0)::int attended_done,
            coalesce(sum(no_show) filter (where status <> 'canceled' and starts_at < ${now}), 0)::int noshow_done,
            coalesce(sum(bookable) filter (where status <> 'canceled' and starts_at < ${now}), 0)::int bookable_done,
            coalesce(sum(confirmed) filter (where status <> 'canceled' and starts_at < ${now}), 0)::int confirmed_done,
            coalesce(sum(bookable) filter (where status = 'scheduled' and starts_at >= ${now}), 0)::int bookable_up,
            coalesce(sum(confirmed) filter (where status = 'scheduled' and starts_at >= ${now}), 0)::int confirmed_up,
            coalesce(sum(canceled) filter (where status <> 'canceled'), 0)::int canceled_res,
            avg(lead_hours)::float lead
       from cs`, params);
  const r = rows[0] as Record<string, number>;
  const attendedDen = r.attended_done + r.noshow_done;
  return {
    totalClasses: r.total, canceledClasses: r.canceled, completedClasses: r.completed, upcomingClasses: r.upcoming,
    reservedOccupancy: reservedOccupancy(r.confirmed_all, r.bookable_all),
    attendedOccupancy: reservedOccupancy(r.attended_done, r.bookable_done),
    availableSpotsUpcoming: Math.max(0, r.bookable_up - r.confirmed_up),
    bookableCapacityUpcoming: r.bookable_up, confirmedUpcoming: r.confirmed_up,
    cancellationRate: r.confirmed_all + r.canceled_res > 0 ? r.canceled_res / (r.confirmed_all + r.canceled_res) : 0,
    noShowRate: attendedDen > 0 ? r.noshow_done / attendedDen : 0,
    attendanceToReservationRatio: r.confirmed_done > 0 ? r.attended_done / r.confirmed_done : 0,
    avgLeadHours: r.lead === null ? null : Math.round(r.lead * 10) / 10,
  };
}

export interface HeatCell { dow: number; hour: number; classes: number; reserved: number; attended: number }

/** Day-of-week × local-hour grid (completed, non-canceled classes) for the occupancy heatmap. */
export async function occupancyHeatmap(db: Queryable, f: OccupancyFilters): Promise<HeatCell[]> {
  const { tz } = await loadOccupancyConfig(db, f.organizationId);
  const params: unknown[] = [];
  const cte = classStats(f, tz, params);
  const now = `$${params.push(f.now.toISOString())}::timestamptz`;
  const { rows } = await db.query<{ dow: number; hour: number; classes: number; confirmed: number; attended: number; bookable: number }>(
    `with ${cte}
     select dow, hour, count(*)::int classes, coalesce(sum(confirmed),0)::int confirmed,
            coalesce(sum(attended),0)::int attended, coalesce(sum(bookable),0)::int bookable
       from cs where status <> 'canceled' and starts_at < ${now} group by dow, hour order by dow, hour`, params);
  return rows.map((r) => ({ dow: r.dow, hour: r.hour, classes: r.classes, reserved: reservedOccupancy(r.confirmed, r.bookable), attended: reservedOccupancy(r.attended, r.bookable) }));
}

export type GroupBy = "instructor" | "class_type" | "location" | "weekday" | "hour";
export interface GroupRow { key: string; label: string; classes: number; reserved: number; attended: number; cancellationRate: number; noShowRate: number }

const GROUP_SQL: Record<GroupBy, { key: string; join: string; label: string }> = {
  instructor: { key: "cs.instructor_id::text", join: "left join instructors g on g.id = cs.instructor_id", label: "coalesce(g.name, 'Unassigned')" },
  class_type: { key: "cs.class_type_id::text", join: "left join class_types g on g.id = cs.class_type_id", label: "coalesce(g.name, 'Unspecified')" },
  location: { key: "cs.location_id::text", join: "left join locations g on g.id = cs.location_id", label: "g.name" },
  weekday: { key: "cs.dow::text", join: "", label: "(array['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'])[cs.dow + 1]" },
  hour: { key: "cs.hour::text", join: "", label: "lpad(cs.hour::text, 2, '0') || ':00'" },
};

export async function occupancyBy(db: Queryable, f: OccupancyFilters, by: GroupBy): Promise<GroupRow[]> {
  const { tz } = await loadOccupancyConfig(db, f.organizationId);
  const params: unknown[] = [];
  const cte = classStats(f, tz, params);
  const now = `$${params.push(f.now.toISOString())}::timestamptz`;
  const g = GROUP_SQL[by];
  const { rows } = await db.query<{ key: string; label: string; classes: number; confirmed: number; bookable: number; attended: number; noshow: number; canceled: number }>(
    `with ${cte}
     select ${g.key} as key, ${g.label} as label, count(*)::int classes, sum(confirmed)::int confirmed, sum(bookable)::int bookable,
            sum(attended)::int attended, sum(no_show)::int noshow, sum(canceled)::int canceled
       from cs ${g.join} where cs.status <> 'canceled' and cs.starts_at < ${now}
      group by 1, 2 order by ${by === "weekday" ? "min(cs.dow)" : by === "hour" ? "min(cs.hour)" : "sum(confirmed)::float / nullif(sum(bookable), 0) desc nulls last"}`, params);
  return rows.map((r) => ({
    key: r.key ?? "none", label: r.label, classes: r.classes, reserved: reservedOccupancy(r.confirmed, r.bookable),
    attended: reservedOccupancy(r.attended, r.bookable),
    cancellationRate: r.confirmed + r.canceled > 0 ? r.canceled / (r.confirmed + r.canceled) : 0,
    noShowRate: r.attended + r.noshow > 0 ? r.noshow / (r.attended + r.noshow) : 0,
  }));
}

export interface UpcomingClass {
  classId: string;
  locationId: string;
  locationName: string;
  className: string;
  instructorName: string | null;
  startsAt: Date;
  hoursUntil: number;
  capacity: number;
  bookableCapacity: number;
  confirmed: number;
  waitlisted: number;
  remaining: number;
  fillPct: number; // 0-1 current reserved occupancy
  historicalFillPct: number | null; // same studio/weekday/hour over the prior weeks
  recentCancellations: number; // canceled in the last 24 h
  status: string;
  bookingUrl: string | null;
}

/**
 * Upcoming (scheduled) classes with live reserved occupancy, history for the same
 * slot, and cancellation activity. History = pooled reserved occupancy of completed,
 * non-canceled classes at the same studio, weekday and start hour in the prior `historyWeeks`.
 */
export async function upcomingClasses(
  db: Queryable,
  input: { organizationId: string; now: Date; withinHours?: number; locationIds?: string[]; historyWeeks?: number; includeCanceled?: boolean },
): Promise<UpcomingClass[]> {
  const { tz } = await loadOccupancyConfig(db, input.organizationId);
  const until = addHours(input.now, input.withinHours ?? 72);
  const histFrom = addDays(input.now, -7 * (input.historyWeeks ?? 8));
  const { rows } = await db.query<{
    class_id: string; location_id: string; location_name: string; class_name: string | null; instructor_name: string | null;
    starts_at: Date; capacity: number; bookable: number; confirmed: number; waitlisted: number; recent_cancels: number;
    status: string; booking_url: string | null; hist: number | null;
  }>(
    `with hist2 as (
        select c.location_id, extract(dow from c.starts_at at time zone $6)::int dow, extract(hour from c.starts_at at time zone $6)::int hr,
               sum(c.bookable_capacity)::float as cap, sum(x.n)::float as conf
          from classes c
          left join lateral (select count(*) n from reservations r where r.class_id = c.id and r.status = 'confirmed') x on true
         where c.organization_id = $1 and c.status = 'completed' and c.starts_at >= $4 and c.starts_at < $3
         group by 1, 2, 3
     )
     select c.id as class_id, c.location_id, l.name as location_name, ct.name as class_name, i.name as instructor_name, c.starts_at,
            c.capacity, c.bookable_capacity as bookable,
            count(r.id) filter (where r.status = 'confirmed')::int confirmed,
            count(r.id) filter (where r.status = 'waitlisted')::int waitlisted,
            count(r.id) filter (where r.status in ('canceled', 'late_canceled') and r.canceled_at > $3 - interval '24 hours')::int recent_cancels,
            c.status, c.booking_url,
            (select h.conf / nullif(h.cap, 0) from hist2 h where h.location_id = c.location_id
               and h.dow = extract(dow from c.starts_at at time zone $6)::int and h.hr = extract(hour from c.starts_at at time zone $6)::int) as hist
       from classes c
       join locations l on l.id = c.location_id
       left join class_types ct on ct.id = c.class_type_id
       left join instructors i on i.id = c.instructor_id
       left join reservations r on r.class_id = c.id
      where c.organization_id = $1 and c.starts_at >= $3 and c.starts_at < $2
        and ($5::uuid[] is null or c.location_id = any($5::uuid[]))
        and ($7::boolean or c.status = 'scheduled')
      group by c.id, l.name, ct.name, i.name
      order by c.starts_at, l.name`,
    [input.organizationId, until.toISOString(), input.now.toISOString(), histFrom.toISOString(),
      input.locationIds?.length ? input.locationIds : null, tz, input.includeCanceled ?? false]);
  return rows.map((r) => ({
    classId: r.class_id, locationId: r.location_id, locationName: r.location_name, className: r.class_name ?? "Class",
    instructorName: r.instructor_name, startsAt: r.starts_at, hoursUntil: Math.round(((r.starts_at.getTime() - input.now.getTime()) / 3_600_000) * 10) / 10,
    capacity: r.capacity, bookableCapacity: r.bookable, confirmed: r.confirmed, waitlisted: r.waitlisted,
    remaining: Math.max(0, r.bookable - r.confirmed), fillPct: reservedOccupancy(r.confirmed, r.bookable),
    historicalFillPct: r.hist, recentCancellations: r.recent_cancels, status: r.status, bookingUrl: r.booking_url,
  }));
}

/**
 * Point-in-time occupancy snapshots, idempotent per hour: reserved occupancy for classes in
 * the next 48 h, attended occupancy for classes that finished in the last 24 h. Snapshots let
 * the dashboard show how a class filled over time and how cancellation trends evolved.
 */
export async function snapshotOccupancy(db: Queryable, input: { organizationId: string; now: Date }): Promise<{ reserved: number; attended: number }> {
  const bucket = new Date(Math.floor(input.now.getTime() / 3_600_000) * 3_600_000).toISOString();
  const common = `from classes c
      left join lateral (select count(*) filter (where r.status = 'confirmed') as confirmed,
                                count(*) filter (where r.status = 'waitlisted') as waitlisted,
                                count(*) filter (where r.status in ('canceled', 'late_canceled')) as canceled
                           from reservations r where r.class_id = c.id) x on true`;
  const reserved = await db.query(
    `insert into class_occupancy_snapshots (organization_id, class_id, location_id, kind, snapshot_at, bookable_capacity, confirmed, waitlisted, canceled, fill_pct, hours_before_start)
     select c.organization_id, c.id, c.location_id, 'reserved', $2::timestamptz, c.bookable_capacity, x.confirmed, x.waitlisted, x.canceled,
            round(100.0 * x.confirmed / nullif(c.bookable_capacity, 0), 2), round(extract(epoch from (c.starts_at - $3::timestamptz)) / 3600.0, 2)
       ${common}
      where c.organization_id = $1 and c.status = 'scheduled' and c.starts_at >= $3 and c.starts_at < $3::timestamptz + interval '48 hours'
        and c.bookable_capacity > 0
     on conflict (class_id, kind, snapshot_at) do nothing`, [input.organizationId, bucket, input.now.toISOString()]);
  const attended = await db.query(
    `insert into class_occupancy_snapshots (organization_id, class_id, location_id, kind, snapshot_at, bookable_capacity, confirmed, waitlisted, canceled, fill_pct, hours_before_start)
     select c.organization_id, c.id, c.location_id, 'attended', $2::timestamptz, c.bookable_capacity,
            (select count(*) from attendance_events a where a.class_id = c.id and a.status = 'checked_in')::int, x.waitlisted, x.canceled,
            round(100.0 * (select count(*) from attendance_events a where a.class_id = c.id and a.status = 'checked_in') / nullif(c.bookable_capacity, 0), 2), 0
       ${common}
      where c.organization_id = $1 and c.status <> 'canceled' and c.starts_at < $3 and c.starts_at >= $3::timestamptz - interval '24 hours'
        and c.bookable_capacity > 0
     on conflict (class_id, kind, snapshot_at) do nothing`, [input.organizationId, bucket, input.now.toISOString()]);
  return { reserved: reserved.rowCount, attended: attended.rowCount };
}
