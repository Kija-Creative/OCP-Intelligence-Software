import { z } from "zod";
import type { Database, Queryable } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { audit } from "@/lib/audit";
import { hasPermission, type Role } from "@/lib/auth/permissions";
import { addDays, localParts, zonedToUtc } from "@/lib/time";
import { occupancyBy } from "@/modules/occupancy/service";
import { campaignReportRows } from "./revenue";

/**
 * CSV exports. Framework-free: the route handler only authenticates and forwards here.
 *
 * Safety properties (all covered by tests):
 *  - every cell is escaped per RFC 4180 AND spreadsheet formula injection is neutralised
 *    (a text cell starting with = + - @ TAB or CR gets a leading apostrophe);
 *  - queries run through withActor(staff) so row-level security applies;
 *  - exports carry member ids and first names at most: never e-mail addresses or phone numbers;
 *  - every export (and every refused attempt) writes an append-only audit_logs record.
 */

// ---------------------------------------------------------------------------
// CSV building (pure)
// ---------------------------------------------------------------------------

export type CsvValue = string | number | boolean | Date | null | undefined;

const FORMULA_TRIGGER = /^[=+\-@\t\r]/;

/** Spreadsheet apps evaluate a text cell that starts with one of these characters as a formula. */
export const neutralizeFormula = (s: string): string => (FORMULA_TRIGGER.test(s) ? `'${s}` : s);

/**
 * Serialises one cell. Numbers are written as numbers (they cannot carry a formula, and
 * prefixing a negative amount would turn it into text); every string is neutralised.
 */
export function csvCell(v: CsvValue): string {
  if (v === null || v === undefined) return "";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "";
  if (typeof v === "boolean") return v ? "true" : "false";
  const text = v instanceof Date ? (Number.isNaN(v.getTime()) ? "" : v.toISOString()) : neutralizeFormula(v);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

/** RFC 4180 document: CRLF line endings, header row first, trailing CRLF. */
export function toCsv(columns: readonly string[], rows: readonly (readonly CsvValue[])[]): string {
  const lines = [columns.map(csvCell).join(","), ...rows.map((r) => r.map(csvCell).join(","))];
  return lines.join("\r\n") + "\r\n";
}

// ---------------------------------------------------------------------------
// Export catalogue
// ---------------------------------------------------------------------------

export const EXPORT_TYPES = [
  "studio_performance", "member_retention", "reward_activity", "campaign_results",
  "revenue_attribution", "class_occupancy", "reward_fulfillment_costs",
] as const;
export type ExportType = (typeof EXPORT_TYPES)[number];

export const EXPORT_META: Record<ExportType, { label: string; description: string; personalData: string; supportsStudio: boolean }> = {
  studio_performance: {
    label: "Studio performance", supportsStudio: true, personalData: "None",
    description: "Per studio: classes held, reserved and attended occupancy, cancellation and no-show rates, net paid purchases.",
  },
  member_retention: {
    label: "Member retention", supportsStudio: true, personalData: "Member id and first name",
    description: "Latest risk classification per member with attendance cadence and current membership type. Studio filter uses the member's most-attended studio.",
  },
  reward_activity: {
    label: "Reward activity", supportsStudio: true, personalData: "Member id and first name",
    description: "Rewards issued or redeemed in the range with status, studio redeemed at, fulfillment cost and retail value (kept separate).",
  },
  campaign_results: {
    label: "Campaign results", supportsStudio: true, personalData: "None",
    description: "Per campaign: sends, direct / estimated bookings, holdout lift with reliability, costs and cost per incremental booking. Observational, not proven revenue.",
  },
  revenue_attribution: {
    label: "Revenue attribution", supportsStudio: false, personalData: "None",
    description: "Recorded revenue events grouped by type, attribution (direct / estimated / unattributed) and campaign. Not filterable by studio.",
  },
  class_occupancy: {
    label: "Class occupancy", supportsStudio: true, personalData: "None",
    description: "One row per class: capacity, confirmed, waitlisted, canceled, attended and no-show counts with occupancy percentages.",
  },
  reward_fulfillment_costs: {
    label: "Reward fulfillment costs", supportsStudio: false, personalData: "None",
    description: "Per reward: issued, redeemed, outstanding, fulfillment cost versus retail value (reported separately) and outstanding liability. Not filterable by studio.",
  },
};

export const isExportType = (t: string): t is ExportType => (EXPORT_TYPES as readonly string[]).includes(t);

/** Hard cap so one export can never pull an unbounded table. Truncation is flagged, never silent. */
export const MAX_EXPORT_ROWS = 50_000;
export const MAX_RANGE_DAYS = 366;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const emptyToUndefined = (v: unknown) => (typeof v === "string" && v.trim() === "" ? undefined : v);

export const exportQuerySchema = z.object({
  range: z.preprocess(emptyToUndefined, z.enum(["7", "28", "90"]).optional()),
  from: z.preprocess(emptyToUndefined, z.iso.date().optional()),
  to: z.preprocess(emptyToUndefined, z.iso.date().optional()),
  studio: z.preprocess(emptyToUndefined, z.string().regex(UUID, "studio must be a UUID").optional()),
}).refine((q) => (q.from === undefined) === (q.to === undefined), { message: "from and to must be given together" });

export type ExportQuery = z.infer<typeof exportQuerySchema>;

export interface ExportRange { from: Date; to: Date; label: string }

/**
 * `from`/`to` are inclusive local calendar dates in the organization's zone; otherwise
 * `range` days ending now (default 28). Returns a half-open [from, to) interval in UTC.
 */
export function resolveExportRange(q: ExportQuery, now: Date, tz: string): ExportRange | { error: string } {
  if (q.from && q.to) {
    const [fy, fm, fd] = q.from.split("-").map(Number);
    const [ty, tm, td] = q.to.split("-").map(Number);
    const from = zonedToUtc(fy, fm, fd, 0, 0, tz);
    const to = zonedToUtc(ty, tm, td + 1, 0, 0, tz);
    if (to <= from) return { error: "to must be on or after from" };
    if ((to.getTime() - from.getTime()) / 86_400_000 > MAX_RANGE_DAYS + 1) return { error: `Range may not exceed ${MAX_RANGE_DAYS} days` };
    return { from, to, label: `${q.from} to ${q.to}` };
  }
  const days = Number(q.range ?? "28");
  return { from: addDays(now, -days), to: now, label: `last ${days} days` };
}

const localDate = (d: Date, tz: string) => {
  const p = localParts(d, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
};
// ---------------------------------------------------------------------------
// Printable management views: weekly and monthly windows
// ---------------------------------------------------------------------------

export interface ReportPeriod {
  from: Date;
  /** Exclusive end. May be in the future for the current week / month. */
  to: Date;
  /** First and last LOCAL calendar day, yyyy-mm-dd. */
  startDate: string;
  endDate: string;
  /** True while the period has not finished: figures are period-to-date. */
  partial: boolean;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

/** Seven local days ending on `end` (default today). A future end date is refused. */
export function weeklyWindow(end: string | undefined, now: Date, tz: string): ReportPeriod | { error: string } {
  const today = localDate(now, tz);
  const endDate = end && end.trim() !== "" ? end.trim() : today;
  if (!DATE_RE.test(endDate) || !z.iso.date().safeParse(endDate).success) return { error: "Choose a valid end date." };
  if (endDate > today) return { error: "The week cannot end in the future." };
  const [y, m, d] = endDate.split("-").map(Number);
  const from = zonedToUtc(y, m, d - 6, 0, 0, tz);
  const to = zonedToUtc(y, m, d + 1, 0, 0, tz);
  return { from, to, startDate: localDate(from, tz), endDate, partial: to > now };
}

/** A whole local calendar month ("2026-03", default the current month). A future month is refused. */
export function monthlyWindow(month: string | undefined, now: Date, tz: string): ReportPeriod | { error: string } {
  const current = localDate(now, tz).slice(0, 7);
  const ym = month && month.trim() !== "" ? month.trim() : current;
  const mm = MONTH_RE.exec(ym);
  if (!mm) return { error: "Choose a valid month." };
  if (ym > current) return { error: "That month has not started yet." };
  const y = Number(mm[1]);
  const m = Number(mm[2]);
  const from = zonedToUtc(y, m, 1, 0, 0, tz);
  const to = zonedToUtc(y, m + 1, 1, 0, 0, tz);
  return { from, to, startDate: localDate(from, tz), endDate: localDate(new Date(to.getTime() - 1), tz), partial: to > now };
}

const pct1 = (x: number) => Math.round(x * 1000) / 10;
const ratio = (n: number, d: number) => (d > 0 ? pct1(n / d) : null);

// ---------------------------------------------------------------------------
// Builders
// ---------------------------------------------------------------------------

interface BuildCtx {
  tx: Queryable;
  org: string;
  from: Date;
  to: Date;
  now: Date;
  tz: string;
  /** Studios the export is limited to (undefined = all). */
  studios: string[] | undefined;
  /** Row cap + 1 so truncation can be detected. */
  limit: number;
}
interface Built { columns: string[]; rows: CsvValue[][] }

const iso = (d: Date) => d.toISOString();

async function studioPerformance(c: BuildCtx): Promise<Built> {
  const occ = await occupancyBy(c.tx, { organizationId: c.org, from: c.from, to: c.to, now: c.now, locationIds: c.studios }, "location");
  const { rows: buys } = await c.tx.query<{ location_id: string; n: number; cents: number }>(
    `select location_id, count(*)::int n, coalesce(sum(amount_cents - refunded_cents), 0)::int cents from purchase_records
      where organization_id = $1 and purchased_at >= $2 and purchased_at < $3 and location_id is not null
        and ($4::uuid[] is null or location_id = any($4::uuid[])) group by 1`,
    [c.org, iso(c.from), iso(c.to), c.studios ?? null]);
  const by = new Map(buys.map((b) => [b.location_id, b] as const));
  return {
    columns: ["studio_id", "studio", "classes_held", "reserved_occupancy_pct", "attended_occupancy_pct", "cancellation_rate_pct", "no_show_rate_pct", "purchases_count", "purchases_net_cents"],
    rows: occ.map((r) => [r.key, r.label, r.classes, pct1(r.reserved), pct1(r.attended), pct1(r.cancellationRate), pct1(r.noShowRate), by.get(r.key)?.n ?? 0, by.get(r.key)?.cents ?? 0]),
  };
}

async function memberRetention(c: BuildCtx): Promise<Built> {
  // Latest evaluation on or before the last day of the range (as_of is a local calendar date).
  const asOf = localDate(new Date(c.to.getTime() - 1), c.tz);
  const { rows } = await c.tx.query<{
    member_id: string; first_name: string; as_of: string; classification: string; score: number; days_since: number | null;
    attended_28d: number | null; attended_56d: number | null; cancellations_28d: number | null; upcoming: number | null;
    membership_type: string | null; membership_status: string | null;
  }>(
    `with latest as (
        select distinct on (member_id) member_id, as_of, score, classification, days_since_last_attendance
          from member_risk_snapshots where organization_id = $1 and as_of <= $2::date order by member_id, as_of desc),
      prof as (
        select distinct on (member_id) member_id, attended_28d, attended_56d, cancellations_28d, upcoming_bookings, preferred_location_id
          from member_attendance_profiles where organization_id = $1 and as_of <= $2::date order by member_id, as_of desc)
     select m.id as member_id, m.first_name, l.as_of::text as as_of, l.classification, l.score, l.days_since_last_attendance as days_since,
            p.attended_28d, p.attended_56d, p.cancellations_28d, p.upcoming_bookings as upcoming,
            cm.membership_type, cm.status as membership_status
       from latest l
       join members m on m.id = l.member_id and m.organization_id = $1
       left join prof p on p.member_id = l.member_id
       left join lateral (select ms.membership_type, ms.status from membership_snapshots ms where ms.organization_id = $1 and ms.member_id = l.member_id
                           order by case ms.status when 'active' then 1 when 'frozen' then 2 else 3 end, ms.as_of desc, ms.id limit 1) cm on true
      where ($3::uuid[] is null or p.preferred_location_id = any($3::uuid[]))
      order by case l.classification when 'at_risk' then 1 when 'declining' then 2 when 'inactive' then 3 when 'healthy' then 4 else 5 end, l.score desc, m.id
      limit $4`,
    [c.org, asOf, c.studios ?? null, c.limit]);
  return {
    columns: ["member_id", "first_name", "evaluated_on", "risk_class", "risk_score", "days_since_last_attendance", "attended_28d", "attended_56d", "cancellations_28d", "upcoming_bookings", "membership_type", "membership_status"],
    rows: rows.map((r) => [r.member_id, r.first_name, r.as_of, r.classification, r.score, r.days_since, r.attended_28d, r.attended_56d, r.cancellations_28d, r.upcoming, r.membership_type, r.membership_status]),
  };
}

async function rewardActivity(c: BuildCtx): Promise<Built> {
  const { rows } = await c.tx.query<{
    id: string; member_id: string; first_name: string; name: string; reward_type: string; status: string; issued_at: Date;
    expires_at: Date | null; redeemed_at: Date | null; studio: string | null; method: string | null; cost: number; retail: number; task_status: string | null;
  }>(
    `select ir.id, ir.member_id, m.first_name, rr.name, rr.reward_type, ir.status, ir.issued_at, ir.expires_at,
            rd.redeemed_at, l.name as studio, rd.method, ir.fulfillment_cost_cents as cost, ir.retail_value_cents as retail, ft.status as task_status
       from issued_rewards ir
       join reward_rules rr on rr.id = ir.reward_rule_id
       join members m on m.id = ir.member_id
       left join reward_redemptions rd on rd.issued_reward_id = ir.id
       left join locations l on l.id = rd.location_id
       left join lateral (select status from fulfillment_tasks where issued_reward_id = ir.id order by created_at desc limit 1) ft on true
      where ir.organization_id = $1
        and ((ir.issued_at >= $2 and ir.issued_at < $3) or (rd.redeemed_at >= $2 and rd.redeemed_at < $3))
        and ($4::uuid[] is null or rd.location_id = any($4::uuid[])
             or (rd.id is null and (rr.applicable_location_ids is null or rr.applicable_location_ids && $4::uuid[])))
      order by ir.issued_at desc, ir.id
      limit $5`,
    [c.org, iso(c.from), iso(c.to), c.studios ?? null, c.limit]);
  return {
    columns: ["issued_reward_id", "member_id", "first_name", "reward", "reward_type", "status", "issued_at_utc", "expires_at_utc", "redeemed_at_utc", "redeemed_studio", "redeem_method", "fulfillment_cost_cents", "retail_value_cents", "staff_task_status"],
    rows: rows.map((r) => [r.id, r.member_id, r.first_name, r.name, r.reward_type, r.status, r.issued_at, r.expires_at, r.redeemed_at, r.studio, r.method, r.cost, r.retail, r.task_status]),
  };
}

async function campaignResultsExport(c: BuildCtx): Promise<Built> {
  const camps = await campaignReportRows(c.tx, { organizationId: c.org, from: c.from, to: c.to, studios: c.studios, limit: 200 });
  const rows: CsvValue[][] = camps.map(({ id, name, objective, status, results: r }) => {
    const noHoldout = r.bookingLift.reliability === "no_holdout";
    return [
      id, name, objective, status, r.sent, r.treatment, r.holdout, r.directBookings, r.estimatedBookings, r.attendances,
      noHoldout ? null : pct1(r.bookingLift.lift), noHoldout ? null : pct1(r.bookingLift.ciLow), noHoldout ? null : pct1(r.bookingLift.ciHigh),
      r.bookingLift.reliability, noHoldout ? null : Math.round(r.bookingLift.incrementalConversions * 10) / 10,
      r.costs.communicationCents, r.costs.rewardFulfillmentCents, r.costPerIncrementalBookingCents,
      r.grossRevenueCents.direct, r.grossRevenueCents.estimated, r.incrementalRevenueCents?.estimate ?? null,
      r.conversionDefinition, "Observational unless reliability is 'significant'; not proven revenue",
    ];
  });
  return {
    columns: ["campaign_id", "campaign", "objective", "status", "messages_sent", "treatment_members", "holdout_members", "direct_bookings", "estimated_bookings", "attendances",
      "lift_pct_points", "lift_ci_low_pct_points", "lift_ci_high_pct_points", "lift_reliability", "incremental_bookings_estimate",
      "communication_cost_cents", "reward_fulfillment_cost_cents", "cost_per_incremental_booking_cents",
      "gross_revenue_direct_cents", "gross_revenue_estimated_cents", "incremental_revenue_estimate_cents", "conversion_definition", "caveat"],
    rows,
  };
}

async function revenueAttribution(c: BuildCtx): Promise<Built> {
  const { rows } = await c.tx.query<{ event_type: string; attribution: string; campaign_id: string | null; campaign: string | null; events: number; cents: number }>(
    `select re.event_type, re.attribution, re.campaign_id, camp.name as campaign, count(*)::int as events, coalesce(sum(re.amount_cents), 0)::int as cents
       from revenue_events re left join campaigns camp on camp.id = re.campaign_id and camp.organization_id = $1
      where re.organization_id = $1 and re.occurred_at >= $2 and re.occurred_at < $3
      group by 1, 2, 3, 4 order by 1, 2, 4 nulls first limit $4`,
    [c.org, iso(c.from), iso(c.to), c.limit]);
  return {
    columns: ["event_type", "attribution", "campaign_id", "campaign", "events", "amount_cents"],
    rows: rows.map((r) => [r.event_type, r.attribution, r.campaign_id, r.campaign, r.events, r.cents]),
  };
}

async function classOccupancy(c: BuildCtx): Promise<Built> {
  // Reservations and attendance are aggregated once per class (hash aggregate) instead of joined row by row:
  // far cheaper under row-level security than a per-class nested loop.
  const { rows } = await c.tx.query<{
    id: string; studio: string; class_type: string | null; instructor: string | null; starts_at: Date; status: string; bookable: number;
    confirmed: number; waitlisted: number; canceled: number; attended: number; no_show: number;
  }>(
    `with cls as (
        select c.id, c.location_id, c.class_type_id, c.instructor_id, c.starts_at, c.status, c.bookable_capacity
          from classes c
         where c.organization_id = $1 and c.starts_at >= $2 and c.starts_at < $3 and ($4::uuid[] is null or c.location_id = any($4::uuid[]))),
      rs as (
        select r.class_id,
               count(*) filter (where r.status = 'confirmed')::int as confirmed,
               count(*) filter (where r.status = 'waitlisted')::int as waitlisted,
               count(*) filter (where r.status in ('canceled', 'late_canceled'))::int as canceled,
               count(ae.id) filter (where ae.status = 'checked_in')::int as attended,
               count(ae.id) filter (where ae.status = 'no_show')::int as no_show
          from reservations r left join attendance_events ae on ae.reservation_id = r.id
         where r.organization_id = $1 and r.class_id in (select id from cls) group by r.class_id)
     select cls.id, l.name as studio, ct.name as class_type, i.name as instructor, cls.starts_at, cls.status, cls.bookable_capacity as bookable,
            coalesce(rs.confirmed, 0)::int as confirmed, coalesce(rs.waitlisted, 0)::int as waitlisted, coalesce(rs.canceled, 0)::int as canceled,
            coalesce(rs.attended, 0)::int as attended, coalesce(rs.no_show, 0)::int as no_show
       from cls
       join locations l on l.id = cls.location_id
       left join class_types ct on ct.id = cls.class_type_id
       left join instructors i on i.id = cls.instructor_id
       left join rs on rs.class_id = cls.id
      order by cls.starts_at, l.name, cls.id
      limit $5`,
    [c.org, iso(c.from), iso(c.to), c.studios ?? null, c.limit]);
  const stamp = (d: Date) => {
    const p = localParts(d, c.tz);
    return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")} ${String(p.hour).padStart(2, "0")}:${String(p.minute).padStart(2, "0")}`;
  };
  return {
    columns: ["class_id", "studio", "class_type", "instructor", "starts_at_utc", "starts_at_local", "status", "bookable_capacity", "confirmed", "waitlisted", "canceled", "attended", "no_show", "reserved_occupancy_pct", "attended_occupancy_pct"],
    rows: rows.map((r) => {
      const held = r.status !== "canceled" && r.starts_at < c.now;
      return [r.id, r.studio, r.class_type, r.instructor, r.starts_at, stamp(r.starts_at), r.status, r.bookable, r.confirmed, r.waitlisted, r.canceled, r.attended, r.no_show,
        r.status === "canceled" ? null : ratio(r.confirmed, r.bookable), held ? ratio(r.attended, r.bookable) : null];
    }),
  };
}

async function rewardFulfillmentCosts(c: BuildCtx): Promise<Built> {
  const { rows } = await c.tx.query<{
    id: string; name: string; reward_type: string; is_active: boolean; unit_cost: number; unit_retail: number; staff: boolean;
    issued: number; redeemed: number; redeemed_cost: number; redeemed_retail: number; outstanding: number; outstanding_cost: number; expired: number; voided: number;
  }>(
    `select rr.id, rr.name, rr.reward_type, rr.is_active, rr.fulfillment_cost_cents as unit_cost, rr.retail_value_cents as unit_retail, rr.requires_staff_fulfillment as staff,
            count(ir.id) filter (where ir.issued_at >= $2 and ir.issued_at < $3)::int as issued,
            count(ir.id) filter (where rd.redeemed_at >= $2 and rd.redeemed_at < $3)::int as redeemed,
            coalesce(sum(rd.fulfillment_cost_cents) filter (where rd.redeemed_at >= $2 and rd.redeemed_at < $3), 0)::int as redeemed_cost,
            coalesce(sum(ir.retail_value_cents) filter (where rd.redeemed_at >= $2 and rd.redeemed_at < $3), 0)::int as redeemed_retail,
            count(ir.id) filter (where ir.status = 'available' and (ir.expires_at is null or ir.expires_at > $4))::int as outstanding,
            coalesce(sum(ir.fulfillment_cost_cents) filter (where ir.status = 'available' and (ir.expires_at is null or ir.expires_at > $4)), 0)::int as outstanding_cost,
            count(ir.id) filter (where ir.issued_at >= $2 and ir.issued_at < $3 and (ir.status = 'expired' or (ir.status = 'available' and ir.expires_at <= $4)))::int as expired,
            count(ir.id) filter (where ir.issued_at >= $2 and ir.issued_at < $3 and ir.status = 'voided')::int as voided
       from reward_rules rr
       left join issued_rewards ir on ir.reward_rule_id = rr.id and ir.organization_id = $1
       left join reward_redemptions rd on rd.issued_reward_id = ir.id
      where rr.organization_id = $1
      group by rr.id order by rr.milestone_stamps, rr.name limit $5`,
    [c.org, iso(c.from), iso(c.to), iso(c.now), c.limit]);
  return {
    columns: ["reward_rule_id", "reward", "reward_type", "rule_active", "unit_fulfillment_cost_cents", "unit_retail_value_cents", "requires_staff_fulfillment",
      "issued_in_range", "redeemed_in_range", "redeemed_fulfillment_cost_cents", "redeemed_retail_value_cents", "expired_of_issued", "voided_of_issued", "outstanding_now", "outstanding_liability_at_cost_cents"],
    rows: rows.map((r) => [r.id, r.name, r.reward_type, r.is_active, r.unit_cost, r.unit_retail, r.staff, r.issued, r.redeemed, r.redeemed_cost, r.redeemed_retail, r.expired, r.voided, r.outstanding, r.outstanding_cost]),
  };
}

const BUILDERS: Record<ExportType, (c: BuildCtx) => Promise<Built>> = {
  studio_performance: studioPerformance,
  member_retention: memberRetention,
  reward_activity: rewardActivity,
  campaign_results: campaignResultsExport,
  revenue_attribution: revenueAttribution,
  class_occupancy: classOccupancy,
  reward_fulfillment_costs: rewardFulfillmentCosts,
};

// ---------------------------------------------------------------------------
// Entry point used by the route handler (and tests)
// ---------------------------------------------------------------------------

export interface ExportStaff { userId: string; orgId: string; role: Exclude<Role, "member">; locationIds: string[] }

export type ExportResult =
  | { ok: true; type: ExportType; filename: string; csv: string; rowCount: number; truncated: boolean }
  | { ok: false; status: 400 | 403 | 404; error: string };

/**
 * Authorises, runs and audits one export. Every failure mode is an explicit status:
 *  403 missing `reports.export` (the refusal is audited too), 404 unknown report, 400 bad parameters.
 */
export async function exportReport(
  db: Database, staff: ExportStaff, rawType: string, rawQuery: Record<string, string | undefined>, now: Date = new Date(),
): Promise<ExportResult> {
  const actor = { kind: "staff", userId: staff.userId } as const;

  if (!hasPermission(staff.role, "reports.export")) {
    try {
      await withActor(db, actor, (tx) => audit(tx, {
        organizationId: staff.orgId, actor, action: "report.export_denied", entityType: "report",
        entityId: isExportType(rawType) ? rawType : "unknown", metadata: { role: staff.role },
      }));
    } catch { /* the refusal stands even if the audit write cannot be made */ }
    return { ok: false, status: 403, error: "You do not have permission to export reports." };
  }
  if (!isExportType(rawType)) return { ok: false, status: 404, error: "Unknown report type." };
  const type: ExportType = rawType;

  const parsed = exportQuerySchema.safeParse(rawQuery);
  if (!parsed.success) return { ok: false, status: 400, error: parsed.error.issues.map((i) => `${i.path.join(".") || "query"}: ${i.message}`).join("; ") };
  const q = parsed.data;
  if (q.studio && !EXPORT_META[type].supportsStudio) return { ok: false, status: 400, error: "This report cannot be filtered by studio." };

  return withActor(db, actor, async (tx): Promise<ExportResult> => {
    const { rows } = await tx.query<{ timezone: string }>("select timezone from organization_settings where organization_id = $1", [staff.orgId]);
    const tz = rows[0]?.timezone ?? "America/Chicago";
    const range = resolveExportRange(q, now, tz);
    if ("error" in range) return { ok: false, status: 400, error: range.error };

    // Studio scope: the requested studio must exist in this organization AND inside the staff member's own studios.
    let studios: string[] | undefined = staff.locationIds.length ? staff.locationIds : undefined;
    if (q.studio) {
      if (studios && !studios.includes(q.studio)) return { ok: false, status: 403, error: "That studio is outside your access." };
      const known = await tx.query("select 1 from locations where id = $1 and organization_id = $2", [q.studio, staff.orgId]);
      if (known.rows.length === 0) return { ok: false, status: 400, error: "Unknown studio." };
      studios = [q.studio];
    }

    const built = await BUILDERS[type]({ tx, org: staff.orgId, from: range.from, to: range.to, now, tz, studios, limit: MAX_EXPORT_ROWS + 1 });
    const truncated = built.rows.length > MAX_EXPORT_ROWS;
    const outRows = truncated ? built.rows.slice(0, MAX_EXPORT_ROWS) : built.rows;
    await audit(tx, {
      organizationId: staff.orgId, actor, action: "report.exported", entityType: "report", entityId: type,
      metadata: { type, range: range.label, from: iso(range.from), to: iso(range.to), studio_id: q.studio ?? null, row_count: outRows.length, truncated },
    });
    const name = `ocp-${type.replace(/_/g, "-")}_${localDate(range.from, tz)}_${localDate(new Date(range.to.getTime() - 1), tz)}.csv`;
    return { ok: true, type, filename: name, csv: toCsv(built.columns, outRows), rowCount: outRows.length, truncated };
  });
}
