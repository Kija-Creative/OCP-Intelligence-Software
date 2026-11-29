import { randomUUID } from "node:crypto";
import type { Database } from "@/lib/database/types";
import { addHours } from "@/lib/time";
import { DEFAULT_BRANDING, DEFAULT_COST_CONFIG, DEFAULT_MESSAGING_CONFIG, DEFAULT_OCCUPANCY_CONFIG, DEFAULT_RETENTION_CONFIG } from "@/config/defaults";

/** Fixed clock used across tests: Wednesday 2026-03-11 11:00 America/Chicago. */
export const NOW = new Date("2026-03-11T16:00:00Z");

let seq = 0;
const n = () => ++seq;

export interface TestOrg {
  orgId: string;
  locId: string;
  locId2: string;
  programId: string;
  socksRuleId: string;
  guestRuleId: string;
  users: { owner: string; frontDeskA: string; manager: string; analyst: string };
}

export async function makeUser(db: Database, orgId: string, role: string, locationIds: string[] = []) {
  const id = randomUUID();
  await db.query("insert into auth.users (id, email) values ($1,$2)", [id, `${role}.${n()}@t.test`]);
  await db.query("insert into staff_users (id, email, full_name) values ($1,$2,$3)", [id, `${role}.${n()}@t.test`, `Test ${role}`]);
  await db.query("insert into organization_memberships (organization_id, user_id, role, location_ids) values ($1,$2,$3,$4::uuid[])", [orgId, id, role, locationIds]);
  return id;
}

/** Minimal organization with two studios, an active program (5 -> socks, 10 -> guest pass) and staff. */
export async function makeOrg(db: Database, opts: { cycleLength?: number; maxMultiplier?: number } = {}): Promise<TestOrg> {
  const orgId = randomUUID();
  const k = n();
  await db.query("insert into organizations (id, slug, name, is_demo) values ($1,$2,$3,true)", [orgId, `test-org-${k}`, `Test Org ${k}`]);
  await db.query(
    `insert into organization_settings (organization_id, branding, retention_config, occupancy_config, messaging_config, cost_config, promotional_sending_enabled)
     values ($1,$2::jsonb,$3::jsonb,$4::jsonb,$5::jsonb,$6::jsonb,false)`,
    [orgId, JSON.stringify(DEFAULT_BRANDING), JSON.stringify(DEFAULT_RETENTION_CONFIG), JSON.stringify(DEFAULT_OCCUPANCY_CONFIG),
      JSON.stringify(DEFAULT_MESSAGING_CONFIG), JSON.stringify(DEFAULT_COST_CONFIG)]);
  const locId = randomUUID();
  const locId2 = randomUUID();
  for (const [id, slug] of [[locId, "a"], [locId2, "b"]] as const) {
    await db.query("insert into locations (id, organization_id, source, external_id, name, slug) values ($1,$2,'test',$3,$4,$5)", [id, orgId, `loc-${slug}-${k}`, `Studio ${slug}`, `studio-${slug}`]);
  }
  const programId = randomUUID();
  await db.query(
    `insert into loyalty_programs (id, organization_id, name, status, cycle_length, max_stamp_multiplier)
     values ($1,$2,'Test Card','active',$3,$4)`, [programId, orgId, opts.cycleLength ?? 10, opts.maxMultiplier ?? 2]);
  const socksRuleId = randomUUID();
  const guestRuleId = randomUUID();
  await db.query(
    `insert into reward_rules (id, organization_id, program_id, name, reward_type, milestone_stamps, fulfillment_cost_cents, retail_value_cents, requires_staff_fulfillment)
     values ($1,$2,$3,'Grip socks','grip_socks',5,650,1800,false), ($4,$2,$3,'Guest pass','guest_pass',10,1500,1500,true)`,
    [socksRuleId, orgId, programId, guestRuleId]);
  const users = {
    owner: await makeUser(db, orgId, "owner"),
    frontDeskA: await makeUser(db, orgId, "front_desk", [locId]),
    manager: await makeUser(db, orgId, "studio_manager", [locId]),
    analyst: await makeUser(db, orgId, "analyst"),
  };
  return { orgId, locId, locId2, programId, socksRuleId, guestRuleId, users };
}

export async function makeMember(db: Database, orgId: string, over: Partial<{ first: string; email: string | null; phone: string | null; excluded: boolean; locId: string }> = {}) {
  const id = randomUUID();
  const k = n();
  await db.query(
    `insert into members (id, organization_id, source, external_id, first_name, last_name, email, phone, excluded, preferred_location_id, joined_at)
     values ($1,$2,'test',$3,$4,'Tester',$5,$6,$7,$8,$9)`,
    [id, orgId, `m-${k}`, over.first ?? `Member${k}`, over.email === undefined ? `m${k}@example.test` : over.email,
      over.phone === undefined ? "+12145550100" : over.phone, over.excluded ?? false, over.locId ?? null, addHours(NOW, -24 * 200).toISOString()]);
  return id;
}

export async function makeClass(db: Database, orgId: string, locId: string, over: Partial<{ startsAt: Date; capacity: number; bookable: number; status: string; bookingUrl: string | null; classTypeId: string }> = {}) {
  const id = randomUUID();
  const starts = over.startsAt ?? addHours(NOW, -48);
  const cap = over.capacity ?? 10;
  await db.query(
    `insert into classes (id, organization_id, source, external_id, location_id, class_type_id, starts_at, ends_at, capacity, bookable_capacity, status, booking_url)
     values ($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, orgId, `c-${n()}`, locId, over.classTypeId ?? null, starts.toISOString(), addHours(starts, 0.85).toISOString(), cap, over.bookable ?? cap,
      over.status ?? (starts < NOW ? "completed" : "scheduled"), over.bookingUrl ?? null]);
  return id;
}

export async function makeClassType(db: Database, orgId: string, name = "Signature Reformer") {
  const id = randomUUID();
  await db.query("insert into class_types (id, organization_id, source, external_id, name) values ($1,$2,'test',$3,$4)", [id, orgId, `t-${n()}`, name]);
  return id;
}

export async function book(db: Database, o: { orgId: string; classId: string; memberId: string; locId: string; status?: string; bookedAt?: Date; payment?: string; channel?: string }) {
  const id = randomUUID();
  await db.query(
    `insert into reservations (id, organization_id, source, external_id, class_id, member_id, location_id, status, booked_at, canceled_at, payment_type, booking_channel)
     values ($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [id, o.orgId, `r-${n()}`, o.classId, o.memberId, o.locId, o.status ?? "confirmed", (o.bookedAt ?? addHours(NOW, -72)).toISOString(),
      o.status === "canceled" || o.status === "late_canceled" ? addHours(NOW, -60).toISOString() : null, o.payment ?? "unlimited", o.channel ?? "app"]);
  return id;
}

/** Books (confirmed unless stated) and records an attendance event; returns both ids. */
export async function attend(db: Database, o: {
  orgId: string; classId: string; memberId: string; locId: string; status?: "checked_in" | "no_show";
  verified?: boolean; reservationStatus?: string; occurredAt?: Date; bookedAt?: Date; payment?: string;
}) {
  const reservationId = await book(db, { ...o, status: o.reservationStatus ?? "confirmed" });
  const id = randomUUID();
  await db.query(
    `insert into attendance_events (id, organization_id, source, external_id, reservation_id, class_id, member_id, location_id, status, occurred_at, verified)
     values ($1,$2,'test',$3,$4,$5,$6,$7,$8,$9,$10)`,
    [id, o.orgId, `a-${n()}`, reservationId, o.classId, o.memberId, o.locId, o.status ?? "checked_in",
      (o.occurredAt ?? addHours(NOW, -47)).toISOString(), o.verified ?? true]);
  return { attendanceId: id, reservationId };
}

/** Enrolled account with `enrolledAt` (default: long before the fixture attendance). */
export async function enrolled(db: Database, orgId: string, memberId: string, enrolledAt = addHours(NOW, -24 * 90)) {
  const { enrollMember } = await import("@/modules/loyalty/service");
  return db.transaction((tx) => enrollMember(tx, { organizationId: orgId, memberId, now: enrolledAt }));
}

/** Creates `count` verified attended classes (one hour apart, oldest first). Returns attendance ids. */
export async function attendMany(db: Database, o: { orgId: string; memberId: string; locId: string; count: number; startHoursAgo?: number }) {
  const ids: string[] = [];
  for (let i = 0; i < o.count; i++) {
    const startsAt = addHours(NOW, -(o.startHoursAgo ?? 100) + i * 2);
    const classId = await makeClass(db, o.orgId, o.locId, { startsAt });
    const { attendanceId } = await attend(db, { orgId: o.orgId, classId, memberId: o.memberId, locId: o.locId, occurredAt: startsAt });
    ids.push(attendanceId);
  }
  return ids;
}
