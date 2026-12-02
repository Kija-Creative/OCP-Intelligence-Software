import { randomUUID } from "node:crypto";
import type { Database } from "@/lib/database/types";
import { audit } from "@/lib/audit";
import { SYSTEM } from "@/lib/database/actor";
import { JOB_HANDLERS } from "@/lib/jobs/handlers";
import { runDueJobs, scheduleRecurringJobs } from "@/lib/jobs/queue";
import { addDays, addHours } from "@/lib/time";

/**
 * DEMONSTRATION TOOLS: simulate things the studio system (Arketa) would report, so the full
 * workflow can be shown and tested without a live connection. Every function refuses to run unless
 * the organization is flagged `is_demo`, and every record it writes has source = 'demo'.
 * These never run against a real organization.
 */
async function assertDemoOrg(db: Database, organizationId: string) {
  const { rows } = await db.query<{ is_demo: boolean }>("select is_demo from organizations where id = $1", [organizationId]);
  if (!rows[0]?.is_demo) throw new Error("Demonstration tools are only available for demonstration organizations");
}

export interface EnrollmentCandidate { id: string; firstName: string; email: string; phoneLast4: string; slug: string }

/** Seeded members who are not enrolled, with the details the public enrollment form asks for. */
export async function listEnrollmentCandidates(db: Database, organizationId: string, limit = 5): Promise<EnrollmentCandidate[]> {
  await assertDemoOrg(db, organizationId);
  const { rows } = await db.query<{ id: string; first_name: string; email: string; phone: string; slug: string }>(
    `select m.id, m.first_name, m.email, m.phone, o.slug from members m join organizations o on o.id = m.organization_id
      where m.organization_id = $1 and m.email is not null and m.phone is not null and not m.excluded
        and not exists (select 1 from loyalty_accounts a where a.member_id = m.id)
      order by m.external_id limit $2`, [organizationId, limit]);
  return rows.map((r) => ({ id: r.id, firstName: r.first_name, email: r.email, phoneLast4: r.phone.replace(/\D/g, "").slice(-4), slug: r.slug }));
}

/**
 * "The studio system reported N verified attendances since the member enrolled." Moves the enrolment
 * date back N days, creates N past classes and a verified check-in for each (source 'demo').
 */
export async function simulateAttendance(db: Database, input: { organizationId: string; memberId: string; count: number; now?: Date }): Promise<{ created: number }> {
  await assertDemoOrg(db, input.organizationId);
  const count = Math.max(1, Math.min(15, Math.floor(input.count)));
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const acct = await tx.query<{ id: string }>("select id from loyalty_accounts where member_id = $1 and organization_id = $2", [input.memberId, input.organizationId]);
    if (!acct.rows[0]) throw new Error("The member is not enrolled in the loyalty program");
    const loc = await tx.query<{ id: string }>(
      `select coalesce(m.preferred_location_id, (select id from locations where organization_id = $1 order by name limit 1)) as id from members m where m.id = $2`, [input.organizationId, input.memberId]);
    const locationId = loc.rows[0].id;
    await tx.query("update loyalty_accounts set enrolled_at = least(enrolled_at, $2) where id = $1", [acct.rows[0].id, addDays(now, -(count + 1)).toISOString()]);
    for (let i = 0; i < count; i++) {
      const starts = addDays(addHours(now, -2), -(i + 1) + 0.9);
      const cls = await tx.query<{ id: string }>(
        `insert into classes (organization_id, source, external_id, location_id, starts_at, ends_at, capacity, bookable_capacity, status)
         values ($1,'demo',$2,$3,$4,$5,10,10,'completed') returning id`, [input.organizationId, `demo-cls-${randomUUID()}`, locationId, starts.toISOString(), addHours(starts, 0.85).toISOString()]);
      const res = await tx.query<{ id: string }>(
        `insert into reservations (organization_id, source, external_id, class_id, member_id, location_id, status, booked_at, payment_type)
         values ($1,'demo',$2,$3,$4,$5,'confirmed',$6,'unlimited') returning id`, [input.organizationId, `demo-res-${randomUUID()}`, cls.rows[0].id, input.memberId, locationId, addHours(starts, -24).toISOString()]);
      await tx.query(
        `insert into attendance_events (organization_id, source, external_id, reservation_id, class_id, member_id, location_id, status, occurred_at, verified)
         values ($1,'demo',$2,$3,$4,$5,$6,'checked_in',$7,true)`, [input.organizationId, `demo-att-${randomUUID()}`, res.rows[0].id, cls.rows[0].id, input.memberId, locationId, starts.toISOString()]);
    }
    await audit(tx, { organizationId: input.organizationId, actor: SYSTEM, action: "demo.simulate_attendance", entityType: "member", entityId: input.memberId, metadata: { count } });
    return { created: count };
  });
}

/** "The member booked this upcoming class" (a confirmed reservation made now). */
export async function simulateBooking(db: Database, input: { organizationId: string; memberId: string; classId: string; now?: Date }): Promise<{ reservationId: string }> {
  await assertDemoOrg(db, input.organizationId);
  const now = input.now ?? new Date();
  const cls = await db.query<{ location_id: string; status: string; starts_at: Date }>("select location_id, status, starts_at from classes where id = $1 and organization_id = $2", [input.classId, input.organizationId]);
  if (!cls.rows[0] || cls.rows[0].status !== "scheduled" || cls.rows[0].starts_at <= now) throw new Error("That class is not bookable");
  const r = await db.query<{ id: string }>(
    `insert into reservations (organization_id, source, external_id, class_id, member_id, location_id, status, booked_at, payment_type)
     values ($1,'demo',$2,$3,$4,$5,'confirmed',$6,'unlimited')
     on conflict (class_id, member_id) do update set status = 'confirmed', booked_at = excluded.booked_at returning id`,
    [input.organizationId, `demo-res-${randomUUID()}`, input.classId, input.memberId, cls.rows[0].location_id, now.toISOString()]);
  await audit(db, { organizationId: input.organizationId, actor: SYSTEM, action: "demo.simulate_booking", entityType: "class", entityId: input.classId });
  return { reservationId: r.rows[0].id };
}

/**
 * "Time passes: the class is held and the member checks in (verified)." Moves the class into the recent
 * past, marks it completed, and records a verified check-in for the member's reservation.
 */
export async function simulateClassHeld(db: Database, input: { organizationId: string; memberId: string; classId: string; now?: Date }): Promise<void> {
  await assertDemoOrg(db, input.organizationId);
  const now = input.now ?? new Date();
  await db.transaction(async (tx) => {
    const r = await tx.query<{ id: string; location_id: string }>(
      "select id, location_id from reservations where class_id = $1 and member_id = $2 and organization_id = $3 and status = 'confirmed'", [input.classId, input.memberId, input.organizationId]);
    if (!r.rows[0]) throw new Error("The member has no confirmed reservation for that class");
    const starts = addHours(now, -1);
    await tx.query("update classes set starts_at = $2, ends_at = $3, status = 'completed' where id = $1 and organization_id = $4", [input.classId, starts.toISOString(), addHours(starts, 0.85).toISOString(), input.organizationId]);
    await tx.query(
      `insert into attendance_events (organization_id, source, external_id, reservation_id, class_id, member_id, location_id, status, occurred_at, verified)
       values ($1,'demo',$2,$3,$4,$5,$6,'checked_in',$7,true) on conflict (organization_id, source, external_id) do nothing`,
      [input.organizationId, `demo-att-${input.classId}-${input.memberId}`, r.rows[0].id, input.classId, input.memberId, r.rows[0].location_id, starts.toISOString()]);
    await audit(tx, { organizationId: input.organizationId, actor: SYSTEM, action: "demo.simulate_class_held", entityType: "class", entityId: input.classId });
  });
}

/**
 * "A member called in (or canceled late online) to cancel": one confirmed reservation becomes `late_canceled` right now.
 * Nothing is punished here; the scheduler then drafts a freed-spot offer exactly as it would after a real sync.
 */
export async function simulateLateCancellation(db: Database, input: { organizationId: string; classId: string; now?: Date }): Promise<{ reservationId: string; memberId: string }> {
  await assertDemoOrg(db, input.organizationId);
  const now = input.now ?? new Date();
  return db.transaction(async (tx) => {
    const cls = await tx.query<{ starts_at: Date; status: string }>("select starts_at, status from classes where id = $1 and organization_id = $2", [input.classId, input.organizationId]);
    if (!cls.rows[0] || cls.rows[0].status !== "scheduled" || cls.rows[0].starts_at <= now) throw new Error("That class is not upcoming");
    const r = await tx.query<{ id: string; member_id: string }>(
      "select id, member_id from reservations where class_id = $1 and organization_id = $2 and status = 'confirmed' order by booked_at desc limit 1 for update", [input.classId, input.organizationId]);
    if (!r.rows[0]) throw new Error("That class has no confirmed reservation to cancel");
    await tx.query("update reservations set status = 'late_canceled', canceled_at = $2 where id = $1", [r.rows[0].id, now.toISOString()]);
    await audit(tx, { organizationId: input.organizationId, actor: SYSTEM, action: "demo.simulate_late_cancel", entityType: "class", entityId: input.classId });
    return { reservationId: r.rows[0].id, memberId: r.rows[0].member_id };
  });
}

/** Runs the recurring schedule for this organization right now (what the cron tick does). */
export async function runSchedulerNow(db: Database, organizationId: string, now = new Date()) {
  await assertDemoOrg(db, organizationId);
  const scheduled = await scheduleRecurringJobs(db, organizationId, now, undefined, { force: true });
  const summary = await runDueJobs(db, JOB_HANDLERS, { organizationId, maxJobs: 60, budgetMs: 100_000, now: () => now });
  return { scheduled, ...summary };
}
