import type { Database } from "@/lib/database/types";
import { bulkInsert } from "@/lib/database/bulk";
import { DEFAULT_RETENTION_CONFIG, mergeConfig, type RetentionConfig } from "@/config/defaults";
import { addDays, isoDate, localParts } from "@/lib/time";
import { assessRisk, median, type RiskClass } from "./scoring";

export async function loadRetentionConfig(db: Database, organizationId: string): Promise<{ cfg: RetentionConfig; tz: string }> {
  const { rows } = await db.query<{ retention_config: unknown; timezone: string }>(
    "select retention_config, timezone from organization_settings where organization_id = $1", [organizationId]);
  return { cfg: mergeConfig(DEFAULT_RETENTION_CONFIG, rows[0]?.retention_config), tz: rows[0]?.timezone ?? "America/Chicago" };
}

export interface RiskRunResult {
  evaluated: number;
  byClass: Record<RiskClass, number>;
  asOf: string;
}

/** The members to score: anyone with a membership or any booking/attendance history. */
interface MemberRow { id: string; joined_at: Date | null }

function topN<T>(counts: Map<T, number>, n: number): T[] {
  return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, n).map(([k]) => k);
}

/**
 * Recomputes attendance profiles and risk snapshots for every member of an organization
 * as of `now`. Idempotent per (member, local date): re-running the same day overwrites.
 * Everything is derived from attendance_events / reservations: nothing is estimated here.
 */
export async function evaluateMemberRisk(db: Database, input: { organizationId: string; now?: Date }): Promise<RiskRunResult> {
  const now = input.now ?? new Date();
  const org = input.organizationId;
  const { cfg, tz } = await loadRetentionConfig(db, org);
  const asOf = isoDate(new Date(Date.UTC(localParts(now, tz).year, localParts(now, tz).month - 1, localParts(now, tz).day)));
  const lookback = addDays(now, -(cfg.recentWindowDays + cfg.baselineWindowDays + 35)).toISOString();

  const members = (await db.query<MemberRow>("select id, joined_at from members where organization_id = $1", [org])).rows;

  const att = await db.query<{ member_id: string; occurred_at: Date; instructor_id: string | null; location_id: string }>(
    `select ae.member_id, ae.occurred_at, c.instructor_id, ae.location_id
       from attendance_events ae join classes c on c.id = ae.class_id
      where ae.organization_id = $1 and ae.status = 'checked_in' and ae.verified
        and ae.occurred_at > $2 and ae.occurred_at <= $3`, [org, lookback, now.toISOString()]);
  const totals = await db.query<{ member_id: string; total: number; first: Date }>(
    `select member_id, count(*)::int as total, min(occurred_at) as first
       from attendance_events where organization_id = $1 and status = 'checked_in' and verified
        and occurred_at <= $2 group by member_id`, [org, now.toISOString()]);
  const cancels = await db.query<{ member_id: string; n: number }>(
    `select member_id, count(*)::int n from reservations
      where organization_id = $1 and status in ('canceled', 'late_canceled')
        and canceled_at > $2 and canceled_at <= $3 group by member_id`,
    [org, addDays(now, -cfg.recentWindowDays).toISOString(), now.toISOString()]);
  const upcoming = await db.query<{ member_id: string; n: number }>(
    `select r.member_id, count(*)::int n from reservations r join classes c on c.id = r.class_id
      where r.organization_id = $1 and r.status = 'confirmed' and c.status = 'scheduled' and c.starts_at > $2
      group by r.member_id`, [org, now.toISOString()]);

  const byMember = new Map<string, typeof att.rows>();
  for (const r of att.rows) (byMember.get(r.member_id) ?? byMember.set(r.member_id, []).get(r.member_id)!).push(r);
  const totalMap = new Map(totals.rows.map((r) => [r.member_id, r] as const));
  const cancelMap = new Map(cancels.rows.map((r) => [r.member_id, r.n] as const));
  const upMap = new Map(upcoming.rows.map((r) => [r.member_id, r.n] as const));

  const profiles: unknown[][] = [];
  const risks: unknown[][] = [];
  const byClass: Record<RiskClass, number> = { healthy: 0, declining: 0, at_risk: 0, inactive: 0, insufficient_history: 0 };

  for (const m of members) {
    const rows = byMember.get(m.id) ?? [];
    const tot = totalMap.get(m.id);
    const a = assessRisk({
      now, joinedAt: m.joined_at, attendedAt: rows.map((r) => r.occurred_at), totalAttended: tot?.total ?? 0,
      cancellations28d: cancelMap.get(m.id) ?? 0, upcomingBookings: upMap.get(m.id) ?? 0,
    }, cfg);
    byClass[a.classification]++;

    const loc = new Map<string, number>(), instr = new Map<string, number>(), hrs = new Map<number, number>(), dow = new Map<number, number>();
    for (const r of rows) {
      loc.set(r.location_id, (loc.get(r.location_id) ?? 0) + 1);
      if (r.instructor_id) instr.set(r.instructor_id, (instr.get(r.instructor_id) ?? 0) + 1);
      const p = localParts(r.occurred_at, tz);
      hrs.set(p.hour, (hrs.get(p.hour) ?? 0) + 1);
      dow.set(p.weekday, (dow.get(p.weekday) ?? 0) + 1);
    }
    const sorted = rows.map((r) => r.occurred_at.getTime()).sort((x, y) => x - y);
    const gaps = sorted.slice(1).map((x, i) => (x - sorted[i]) / 86_400_000);
    const interval = median(gaps);
    profiles.push([org, m.id, asOf, a.attended28d, a.attended56d, a.weeklyCadence, interval === null ? null : Math.round(interval * 100) / 100,
      a.lastAttendedAt?.toISOString() ?? null, tot?.first?.toISOString() ?? null, cancelMap.get(m.id) ?? 0, upMap.get(m.id) ?? 0,
      topN(loc, 1)[0] ?? null, topN(instr, 2), topN(hrs, 3), topN(dow, 3), tot?.total ?? 0]);
    risks.push([org, m.id, asOf, a.score, a.classification, JSON.stringify(a.factors), a.daysSinceLast, cfg.version]);
  }

  await db.transaction(async (tx) => {
    await bulkInsert(tx, "member_attendance_profiles",
      ["organization_id", "member_id", "as_of", "attended_28d", "attended_56d", "weekly_cadence", "typical_interval_days", "last_attended_at",
        "first_attended_at", "cancellations_28d", "upcoming_bookings", "preferred_location_id", "preferred_instructor_ids", "preferred_hours",
        "preferred_weekdays", "total_attended"], profiles,
      { casts: { preferred_instructor_ids: "uuid[]", preferred_hours: "int[]", preferred_weekdays: "int[]" },
        onConflict: `on conflict (organization_id, member_id, as_of) do update set attended_28d = excluded.attended_28d,
          attended_56d = excluded.attended_56d, weekly_cadence = excluded.weekly_cadence, typical_interval_days = excluded.typical_interval_days,
          last_attended_at = excluded.last_attended_at, first_attended_at = excluded.first_attended_at, cancellations_28d = excluded.cancellations_28d,
          upcoming_bookings = excluded.upcoming_bookings, preferred_location_id = excluded.preferred_location_id,
          preferred_instructor_ids = excluded.preferred_instructor_ids, preferred_hours = excluded.preferred_hours,
          preferred_weekdays = excluded.preferred_weekdays, total_attended = excluded.total_attended` });
    await bulkInsert(tx, "member_risk_snapshots",
      ["organization_id", "member_id", "as_of", "score", "classification", "factors", "days_since_last_attendance", "config_version"], risks,
      { casts: { factors: "jsonb" },
        onConflict: `on conflict (organization_id, member_id, as_of) do update set score = excluded.score,
          classification = excluded.classification, factors = excluded.factors,
          days_since_last_attendance = excluded.days_since_last_attendance, config_version = excluded.config_version` });
  });
  return { evaluated: members.length, byClass, asOf };
}

/** Latest snapshot per member (the most recent as_of date). */
export const LATEST_RISK_SQL = `
  select distinct on (member_id) member_id, as_of, score, classification, factors, days_since_last_attendance
    from member_risk_snapshots where organization_id = $1 order by member_id, as_of desc`;
