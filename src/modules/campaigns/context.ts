import type { Queryable } from "@/lib/database/types";
import { DEFAULT_MESSAGING_CONFIG, mergeConfig, DEFAULT_BRANDING, type MessagingConfig, type OrgBranding } from "@/config/defaults";
import { addDays } from "@/lib/time";
import { sha256 } from "@/lib/security/crypto";
import type { Channel, ConsentStatus } from "@/modules/notifications/policy";
import type { MemberContext } from "./eligibility";

export async function loadMessagingContext(q: Queryable, organizationId: string) {
  const { rows } = await q.query<{ messaging_config: unknown; branding: unknown; timezone: string; promotional_sending_enabled: boolean }>(
    "select messaging_config, branding, timezone, promotional_sending_enabled from organization_settings where organization_id = $1", [organizationId]);
  const r = rows[0];
  return {
    cfg: mergeConfig(DEFAULT_MESSAGING_CONFIG, r?.messaging_config) as MessagingConfig,
    branding: mergeConfig(DEFAULT_BRANDING, r?.branding) as OrgBranding,
    tz: r?.timezone ?? "America/Chicago",
    promotionalSendingEnabled: r?.promotional_sending_enabled ?? false,
  };
}

/**
 * Bulk-loads everything the eligibility rules need for an organization's members.
 * One round trip per fact table rather than per member.
 */
export async function loadMemberContexts(
  q: Queryable,
  input: { organizationId: string; now: Date; memberIds?: string[]; campaignId?: string; objectivePriority?: number; priorities?: Record<string, number> },
): Promise<MemberContext[]> {
  const org = input.organizationId;
  const ids = input.memberIds?.length ? input.memberIds : null;

  const members = await q.query<{
    id: string; first_name: string; email: string | null; phone: string | null; excluded: boolean; preferred_location_id: string | null;
    membership_type: string | null; membership_status: string | null; credits_remaining: number | null;
    last_attended_at: Date | null; preferred_hours: number[] | null; preferred_weekdays: number[] | null;
    preferred_instructor_ids: string[] | null; p_loc: string | null; upcoming_bookings: number | null; attended_28d: number | null;
    classification: string | null; days_since: number | null;
  }>(
    `select m.id, m.first_name, m.email, m.phone, m.excluded, m.preferred_location_id,
            cm.membership_type, cm.status as membership_status, cm.credits_remaining,
            p.last_attended_at, p.preferred_hours, p.preferred_weekdays, p.preferred_instructor_ids, p.preferred_location_id as p_loc,
            p.upcoming_bookings, p.attended_28d, rk.classification, rk.days_since_last_attendance as days_since
       from members m
       left join (select distinct on (member_id) * from membership_snapshots where organization_id = $1
                   order by member_id, case status when 'active' then 1 when 'frozen' then 2 else 3 end, as_of desc, id) cm
              on cm.member_id = m.id -- same preference as the current_memberships view
       left join lateral (select * from member_attendance_profiles pp where pp.organization_id = $1 and pp.member_id = m.id
                           order by as_of desc limit 1) p on true
       left join lateral (select classification, days_since_last_attendance from member_risk_snapshots rr
                           where rr.organization_id = $1 and rr.member_id = m.id order by as_of desc limit 1) rk on true
      where m.organization_id = $1 and ($2::uuid[] is null or m.id = any($2::uuid[]))`, [org, ids]);

  const consent = await q.query<{ member_id: string; channel: Channel; status: ConsentStatus }>(
    "select member_id, channel, status from communication_preferences where organization_id = $1 and category = 'promotional'", [org]);
  const consentMap = new Map<string, Partial<Record<Channel, ConsentStatus>>>();
  for (const c of consent.rows) (consentMap.get(c.member_id) ?? consentMap.set(c.member_id, {}).get(c.member_id)!)[c.channel] = c.status;

  const supp = await q.query<{ channel: Channel; address_hash: string }>("select channel, address_hash from suppression_lists where organization_id = $1", [org]);
  const suppSet = new Set(supp.rows.map((s) => `${s.channel}:${s.address_hash}`));

  const recent = await q.query<{ member_id: string; t: Date }>(
    `select member_id, coalesce(sent_at, scheduled_for) as t from notifications
      where organization_id = $1 and kind = 'promotional' and member_id is not null
        and status in ('queued', 'sending', 'sent', 'delivered') and coalesce(sent_at, scheduled_for) > $2`,
    [org, addDays(input.now, -7).toISOString()]);
  const recentMap = new Map<string, Date[]>();
  for (const r of recent.rows) (recentMap.get(r.member_id) ?? recentMap.set(r.member_id, []).get(r.member_id)!).push(r.t);

  // Members already claimed by another live campaign of equal or higher priority.
  const claimed = new Set<string>();
  if (input.priorities && input.objectivePriority !== undefined) {
    const { rows } = await q.query<{ member_id: string; objective: string }>(
      `select distinct cr.member_id, c.objective
         from campaign_recipients cr join campaigns c on c.id = cr.campaign_id
        where cr.organization_id = $1 and c.status in ('pending_approval', 'approved', 'scheduled', 'running', 'paused')
          and cr.status in ('eligible', 'queued') and ($2::uuid is null or c.id <> $2::uuid)`, [org, input.campaignId ?? null]);
    for (const r of rows) if ((input.priorities[r.objective] ?? 9) <= input.objectivePriority) claimed.add(r.member_id);
  }

  return members.rows.map((m): MemberContext => {
    const suppressed: Partial<Record<Channel, boolean>> = {};
    if (m.email) suppressed.email = suppSet.has(`email:${sha256(m.email.toLowerCase())}`);
    if (m.phone) suppressed.sms = suppSet.has(`sms:${sha256(m.phone)}`);
    return {
      memberId: m.id, firstName: m.first_name, email: m.email, phone: m.phone, excluded: m.excluded,
      preferredLocationId: m.preferred_location_id,
      membership: m.membership_type && m.membership_status
        ? { type: m.membership_type, status: m.membership_status, creditsRemaining: m.credits_remaining } : null,
      profile: m.last_attended_at !== undefined && m.attended_28d !== null ? {
        lastAttendedAt: m.last_attended_at, preferredHours: m.preferred_hours ?? [], preferredWeekdays: m.preferred_weekdays ?? [],
        preferredInstructorIds: m.preferred_instructor_ids ?? [], preferredLocationId: m.p_loc, upcomingBookings: m.upcoming_bookings ?? 0,
        attended28d: m.attended_28d ?? 0,
      } : null,
      riskClass: m.classification, daysSinceLast: m.days_since,
      consent: consentMap.get(m.id) ?? {}, suppressed, recentPromotional: recentMap.get(m.id) ?? [],
      claimedByOtherCampaign: claimed.has(m.id),
    };
  });
}

export interface ClassFacts {
  classId: string;
  locationId: string;
  locationName: string;
  className: string;
  instructorId: string | null;
  instructorName: string | null;
  startsAt: Date;
  status: string;
  bookable: number;
  confirmed: number;
  bookingUrl: string | null;
  scheduleUrl: string | null;
  reservedMemberIds: Set<string>;
  /** Waitlisted reservations: waitlisted members get a freed spot first. */
  waitlisted: number;
  /** Members whose reservation for this class was canceled (late or not). */
  canceledMemberIds: Set<string>;
}

/** Live facts for one class, read fresh (used at build time and again just before each send). */
export async function loadClassFacts(q: Queryable, organizationId: string, classId: string): Promise<ClassFacts | null> {
  const { rows } = await q.query<{
    id: string; location_id: string; location_name: string; class_name: string | null; instructor_id: string | null; instructor_name: string | null;
    starts_at: Date; status: string; bookable: number; confirmed: number; booking_url: string | null; schedule_url: string | null;
  }>(
    `select c.id, c.location_id, l.name as location_name, ct.name as class_name, c.instructor_id, i.name as instructor_name, c.starts_at, c.status,
            c.bookable_capacity as bookable, (select count(*)::int from reservations r where r.class_id = c.id and r.status = 'confirmed') as confirmed,
            c.booking_url, l.schedule_url
       from classes c join locations l on l.id = c.location_id
       left join class_types ct on ct.id = c.class_type_id left join instructors i on i.id = c.instructor_id
      where c.id = $1 and c.organization_id = $2`, [classId, organizationId]);
  const r = rows[0];
  if (!r) return null;
  const res = await q.query<{ member_id: string; status: string }>(
    "select member_id, status from reservations where class_id = $1 and status in ('confirmed', 'waitlisted', 'canceled', 'late_canceled')", [classId]);
  const held = res.rows.filter((x) => x.status === "confirmed" || x.status === "waitlisted");
  return {
    classId: r.id, locationId: r.location_id, locationName: r.location_name, className: r.class_name ?? "class", instructorId: r.instructor_id,
    instructorName: r.instructor_name, startsAt: r.starts_at, status: r.status, bookable: r.bookable, confirmed: r.confirmed,
    bookingUrl: r.booking_url, scheduleUrl: r.schedule_url, reservedMemberIds: new Set(held.map((x) => x.member_id)),
    waitlisted: held.filter((x) => x.status === "waitlisted").length,
    canceledMemberIds: new Set(res.rows.filter((x) => x.status === "canceled" || x.status === "late_canceled").map((x) => x.member_id)),
  };
}
