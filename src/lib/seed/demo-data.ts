import type { Database, Queryable } from "@/lib/database/types";
import { bulkInsert } from "@/lib/database/bulk";
import { createRng, type Rng } from "@/lib/random";
import { addDays, addHours, addMinutes, localParts, startOfLocalWeek, zonedToUtc } from "@/lib/time";
import { sha256 } from "@/lib/security/crypto";
import {
  DEFAULT_BRANDING, DEFAULT_COST_CONFIG, DEFAULT_MESSAGING_CONFIG, DEFAULT_OCCUPANCY_CONFIG, DEFAULT_RETENTION_CONFIG,
} from "@/config/defaults";
import { enrollMember } from "@/modules/loyalty/service";
import { DEFAULT_TEMPLATES } from "@/modules/notifications/templates";

/**
 * Repeatable synthetic dataset for three fictional OCP demo studios.
 *
 * EVERYTHING here is fabricated demonstration data (flagged is_demo, reserved
 * example.test addresses, fictional 555 numbers). No real member data is imported.
 * Same `seed` + same `now` => the same members, classes, reservations and attendance.
 * (Loyalty account codes and reward redemption codes are random by design.)
 */

export interface SeedOptions {
  seed?: number;
  now: Date;
  memberCount?: number;
  tz?: string;
  /** Weeks of history before the current week. */
  historyWeeks?: number;
  /** Weeks of scheduled classes after the current week. */
  futureWeeks?: number;
  /** Fraction of members enrolled in the loyalty program. */
  enrollmentRate?: number;
}

export const DEMO_STAFF = [
  { key: "owner", email: "owner@demo.ocp.test", name: "Demo Owner", role: "owner" },
  { key: "admin", email: "admin@demo.ocp.test", name: "Demo Administrator", role: "org_admin" },
  { key: "manager", email: "manager.a@demo.ocp.test", name: "Demo Manager (Studio A)", role: "studio_manager" },
  { key: "frontdesk", email: "frontdesk.a@demo.ocp.test", name: "Demo Front Desk (Studio A)", role: "front_desk" },
  { key: "analyst", email: "analyst@demo.ocp.test", name: "Demo Analyst", role: "analyst" },
] as const;

export interface SeedResult {
  organizationId: string;
  slug: string;
  locationIds: string[];
  staff: Record<string, { userId: string; email: string; role: string }>;
  counts: Record<string, number>;
}

const STUDIOS = [
  { key: "a", name: "OCP Demo Studio A", slug: "demo-studio-a", pop: 1.0, rooms: [{ name: "Reformer Room 1", cap: 10 }, { name: "Reformer Room 2", cap: 8 }] },
  { key: "b", name: "OCP Demo Studio B", slug: "demo-studio-b", pop: 0.85, rooms: [{ name: "Reformer Room 1", cap: 12 }, { name: "Reformer Room 2", cap: 10 }] },
  { key: "c", name: "OCP Demo Studio C", slug: "demo-studio-c", pop: 0.7, rooms: [{ name: "Reformer Room 1", cap: 10 }, { name: "Reformer Room 2", cap: 8 }] },
];

// [hour, minute, baseDemand]. Weekly total = 3 studios x 83 = 249 classes.
const WEEKDAY_R1: [number, number, number][] = [[6, 0, 0.9], [7, 15, 0.95], [8, 30, 0.8], [9, 45, 0.7], [12, 0, 0.35], [16, 30, 0.45], [17, 45, 0.95], [19, 0, 0.8]];
const WEEKDAY_R2: [number, number, number][] = [[7, 15, 0.8], [9, 45, 0.55], [12, 15, 0.3], [17, 45, 0.85], [19, 0, 0.6]];
const WEEKEND_R1: [number, number, number][] = [[8, 0, 0.7], [9, 15, 0.95], [10, 30, 0.9], [11, 45, 0.65], [13, 0, 0.45]];
const WEEKEND_R2: [number, number, number][] = [[9, 15, 0.8], [10, 30, 0.75], [11, 45, 0.5], [13, 30, 0.4]];

const CLASS_TYPES = [
  { key: "signature", name: "Signature Reformer", cap: null, w: 4 },
  { key: "burn", name: "Reformer Burn", cap: null, w: 3 },
  { key: "beginner", name: "Beginner Reformer", cap: 8, w: 2 },
  { key: "jump", name: "Jump Board Cardio", cap: null, w: 2 },
  { key: "stretch", name: "Reformer Stretch", cap: null, w: 1 },
];

const INSTRUCTORS = ["Alex R.", "Jordan T.", "Sam K.", "Morgan L.", "Taylor B.", "Casey M.", "Riley P.", "Devon S.", "Jamie W.", "Quinn H.", "Avery C.", "Rowan D."];
const FIRST = ["Ava", "Mia", "Zoe", "Lena", "Nora", "Ivy", "Ruby", "Maya", "Elena", "Sofia", "Luna", "Hazel", "Iris", "Clara", "June", "Wren", "Piper", "Nina", "Tess", "Gia", "Eli", "Noah", "Leo", "Theo", "Max", "Omar", "Ravi", "Kai", "Ben", "Cal", "Dani", "Rey", "Sky", "Jules", "Remy", "Blake", "Marco", "Tariq", "Priya", "Anika", "Mateo", "Camila", "Lucia", "Diego", "Imani", "Amara", "Keisha", "Jun", "Mei", "Hana"];
const LAST = ["Alvarez", "Brooks", "Chen", "Dalton", "Ellis", "Foster", "Garza", "Hughes", "Ibarra", "Jensen", "Khan", "Lopez", "Mendez", "Nolan", "Ortiz", "Patel", "Quinn", "Reyes", "Silva", "Tran", "Underwood", "Vasquez", "Walsh", "Xiong", "Young", "Zimmer", "Barnes", "Castillo", "Dixon", "Evans", "Flores", "Grant", "Hayes", "Ito", "James", "Kim", "Lowe", "Morales", "Nguyen", "Owens"];

type Archetype = "core" | "regular" | "casual" | "declining" | "lapsed" | "new" | "intro";
const ARCHETYPE_MIX: [Archetype, number][] = [["core", 14], ["regular", 30], ["casual", 22], ["declining", 8], ["lapsed", 14], ["new", 6], ["intro", 6]];
type Pref = "early" | "morning" | "midday" | "evening" | "weekend";
type Membership = "unlimited" | "class_pack" | "intro_offer" | "drop_in" | "none";

interface SeedClass {
  id: string; ext: string; studio: number; locationId: string; roomId: string; typeId: string;
  instructorId: string; starts: Date; ends: Date; capacity: number; bookable: number;
  pop: number; pref: Pref; status: "scheduled" | "canceled" | "completed"; booked: number; weekIdx: number;
}

interface SeedMember {
  id: string; ext: string; first: string; last: string; archetype: Archetype; studio: number;
  prefs: Pref[]; instructors: string[]; joinedAt: Date; membership: Membership;
  membershipStatus: "active" | "frozen" | "canceled" | "expired" | "none"; credits: number | null;
  lapseWeek: number; joinWeek: number; classesUsed: number; reserved: Set<string>; busy: Set<number>;
}

const hourPref = (h: number, weekend: boolean): Pref => (weekend ? "weekend" : h < 8 ? "early" : h < 12 ? "morning" : h < 16 ? "midday" : "evening");

function weeklyRate(m: SeedMember, w: number): number {
  switch (m.archetype) {
    case "core": return 4.2;
    case "regular": return 2.8;
    case "casual": return 1.6;
    case "declining": return w <= -5 ? 3.4 : w === -4 ? 2.5 : w === -3 ? 1.7 : w === -2 ? 0.9 : w === -1 ? 0.35 : 0.1;
    case "lapsed": return w < m.lapseWeek ? 2.6 : 0;
    case "new": return w >= m.joinWeek ? 2.2 : 0;
    case "intro": return w >= m.joinWeek ? 1.4 : 0;
  }
}

export async function seedDemoData(db: Database, opts: SeedOptions): Promise<SeedResult> {
  const rng = createRng(opts.seed ?? 20260101);
  const tz = opts.tz ?? "America/Chicago";
  const historyWeeks = opts.historyWeeks ?? 10;
  const futureWeeks = opts.futureWeeks ?? 2;
  const memberCount = opts.memberCount ?? 520;
  const now = opts.now;
  const weekStart0 = startOfLocalWeek(now, tz);
  const orgId = rng.uuid();
  const counts: Record<string, number> = {};
  const staff: SeedResult["staff"] = {};

  const result = await db.transaction(async (tx) => {
    // ----------------------------------------------------------------- organization
    await tx.query("insert into organizations (id, slug, name, is_demo) values ($1,'oak-cliff-pilates-demo','Oak Cliff Pilates (DEMO DATA)',true)", [orgId]);
    await tx.query(
      `insert into organization_settings (organization_id, timezone, branding, retention_config, occupancy_config, messaging_config, cost_config)
       values ($1,$2,$3::jsonb,$4::jsonb,$5::jsonb,$6::jsonb,$7::jsonb)`,
      [orgId, tz, JSON.stringify({ ...DEFAULT_BRANDING, name: "Oak Cliff Pilates", logoUrl: undefined, // (undefined = follow the default logo) DEMO placeholder on the brand's own domain: replace with the verified Arketa schedule URL in Settings
          scheduleUrl: "https://www.oakcliffpilates.com/", membershipUrl: "https://www.oakcliffpilates.com/" }), JSON.stringify(DEFAULT_RETENTION_CONFIG),
        JSON.stringify(DEFAULT_OCCUPANCY_CONFIG), JSON.stringify(DEFAULT_MESSAGING_CONFIG), JSON.stringify(DEFAULT_COST_CONFIG)]);

    // ----------------------------------------------------------------- locations & rooms
    const locIds: string[] = [];
    const roomIds: string[][] = [];
    for (const [i, s] of STUDIOS.entries()) {
      const id = rng.uuid();
      locIds.push(id);
      await tx.query(
        `insert into locations (id, organization_id, source, external_id, name, slug, address, timezone)
         values ($1,$2,'demo',$3,$4,$5,$6::jsonb,$7)`,
        [id, orgId, `loc-${s.key}`, s.name, s.slug, JSON.stringify({ note: "Demo address: not a real studio location" }), tz]);
      roomIds[i] = [];
      for (const [ri, r] of s.rooms.entries()) {
        const rid = rng.uuid();
        roomIds[i].push(rid);
        await tx.query("insert into rooms (id, organization_id, location_id, source, external_id, name, capacity) values ($1,$2,$3,'demo',$4,$5,$6)",
          [rid, orgId, id, `room-${s.key}-${ri}`, r.name, r.cap]);
      }
    }
    counts.locations = locIds.length;

    // ----------------------------------------------------------------- staff
    for (const s of DEMO_STAFF) {
      const userId = rng.uuid();
      staff[s.key] = { userId, email: s.email, role: s.role };
      await tx.query("insert into auth.users (id, email) values ($1,$2) on conflict do nothing", [userId, s.email]);
      await tx.query("insert into staff_users (id, email, full_name, is_demo) values ($1,$2,$3,true)", [userId, s.email, s.name]);
      const locs = s.role === "studio_manager" || s.role === "front_desk" ? [locIds[0]] : [];
      await tx.query("insert into organization_memberships (organization_id, user_id, role, location_ids) values ($1,$2,$3,$4::uuid[])", [orgId, userId, s.role, locs]);
    }

    // ----------------------------------------------------------------- catalogue
    const typeIds: Record<string, string> = {};
    for (const t of CLASS_TYPES) {
      const id = rng.uuid();
      typeIds[t.key] = id;
      await tx.query("insert into class_types (id, organization_id, source, external_id, name, default_capacity) values ($1,$2,'demo',$3,$4,$5)", [id, orgId, `type-${t.key}`, t.name, t.cap]);
    }
    const instrIds = INSTRUCTORS.map(() => rng.uuid());
    await bulkInsert(tx, "instructors", ["id", "organization_id", "source", "external_id", "name"],
      INSTRUCTORS.map((n, i) => [instrIds[i], orgId, "demo", `instr-${i}`, n]));
    // Each studio draws on 7 instructors (some shared across studios).
    const studioInstr = STUDIOS.map((_, si) => instrIds.filter((_, i) => (i + si * 3) % 12 < 7));
    const instrPop = new Map(instrIds.map((id) => [id, 0.8 + rng.next() * 0.35] as const));

    // ----------------------------------------------------------------- classes
    const classes: SeedClass[] = [];
    const weeks: SeedClass[][] = [];
    let clsN = 0;
    for (let w = -historyWeeks; w <= futureWeeks; w++) {
      const list: SeedClass[] = [];
      const weekStart = addDays(weekStart0, 7 * w);
      for (let d = 0; d < 7; d++) {
        const p = localParts(addDays(weekStart, d + 0.5), tz);
        const weekend = d >= 5;
        for (const [si, studio] of STUDIOS.entries()) {
          for (const [ri, room] of studio.rooms.entries()) {
            const slots = weekend ? (ri === 0 ? WEEKEND_R1 : WEEKEND_R2) : (ri === 0 ? WEEKDAY_R1 : WEEKDAY_R2);
            for (const [h, mi, base] of slots) {
              const starts = zonedToUtc(p.year, p.month, p.day, h, mi, tz);
              const instr = rng.pick(studioInstr[si]);
              const ct = rng.weighted(CLASS_TYPES, (t) => (base < 0.5 && t.key === "stretch" ? 4 : t.w));
              const capacity = ct.cap ? Math.min(ct.cap, room.cap) : room.cap;
              const bookable = capacity - (rng.chance(0.1) ? 1 : 0);
              const pop = Math.min(1, base * studio.pop * (instrPop.get(instr) ?? 1) * (ri === 1 ? 0.88 : 1));
              const past = starts < now;
              const canceled = rng.chance(past ? 0.02 : 0.015);
              const c: SeedClass = {
                id: rng.uuid(), ext: `cls-${String(++clsN).padStart(5, "0")}`, studio: si, locationId: locIds[si],
                roomId: roomIds[si][ri], typeId: typeIds[ct.key], instructorId: instr, starts, ends: addMinutes(starts, 50),
                capacity, bookable, pop, pref: hourPref(h, weekend), booked: 0, weekIdx: w,
                status: canceled ? "canceled" : past ? "completed" : "scheduled",
              };
              list.push(c);
              classes.push(c);
            }
          }
        }
      }
      weeks.push(list);
    }
    counts.classes = classes.length;

    // ----------------------------------------------------------------- members
    const members: SeedMember[] = [];
    for (let i = 0; i < memberCount; i++) {
      const archetype = rng.weighted(ARCHETYPE_MIX, (a) => a[1])[0];
      const first = rng.pick(FIRST);
      const last = rng.pick(LAST);
      const prefs: Pref[] = [rng.pick(["early", "morning", "midday", "evening", "evening", "morning"] as Pref[])];
      if (rng.chance(0.4)) prefs.push("weekend");
      const joinWeek = archetype === "new" ? rng.int(-3, -1) : archetype === "intro" ? rng.int(-3, 0) : -historyWeeks - rng.int(0, 60);
      let membership: Membership = "unlimited";
      let status: SeedMember["membershipStatus"] = "active";
      const r = rng.next();
      switch (archetype) {
        case "core": case "regular": membership = r < 0.7 ? "unlimited" : "class_pack"; break;
        case "casual": membership = r < 0.15 ? "unlimited" : r < 0.7 ? "class_pack" : "drop_in"; break;
        case "declining": membership = r < 0.6 ? "unlimited" : "class_pack"; break;
        case "lapsed": membership = r < 0.5 ? "unlimited" : "class_pack"; status = rng.chance(0.6) ? (membership === "unlimited" ? "canceled" : "expired") : "active"; break;
        case "new": membership = r < 0.5 ? "unlimited" : "class_pack"; break;
        case "intro": membership = "intro_offer"; break;
      }
      if ((archetype === "regular" || archetype === "casual") && membership === "unlimited" && rng.chance(0.06)) status = "frozen";
      const credits = membership === "class_pack" && status === "active" ? (rng.chance(0.15) ? 0 : rng.int(1, 9)) : membership === "intro_offer" ? rng.int(0, 3) : null;
      members.push({
        id: rng.uuid(), ext: `mem-${String(i + 1).padStart(4, "0")}`, first, last, archetype,
        studio: rng.weighted([0, 1, 2], (s) => STUDIOS[s].pop), prefs,
        instructors: [rng.pick(studioInstr[0]), rng.pick(instrIds)],
        joinedAt: addDays(weekStart0, 7 * joinWeek + rng.int(0, 6)),
        membership, membershipStatus: status, credits,
        lapseWeek: rng.int(-9, -4), joinWeek, classesUsed: 0, reserved: new Set(), busy: new Set(),
      });
    }
    counts.members = members.length;
    await bulkInsert(tx, "members",
      ["id", "organization_id", "source", "external_id", "first_name", "last_name", "email", "phone", "preferred_location_id", "joined_at", "status", "is_demo"],
      members.map((m, i) => [m.id, orgId, "demo", m.ext, m.first, m.last,
        `${m.first}.${m.last}.${i + 1}@example.test`.toLowerCase(),
        `+1214555${String(100 + (i % 100)).padStart(4, "0")}`.slice(0, 12), locIds[m.studio], m.joinedAt.toISOString(),
        m.archetype === "lapsed" && m.membershipStatus !== "active" ? "inactive" : "active", true]));

    // ----------------------------------------------------------------- reservations & attendance
    const resRows: unknown[][] = [];
    const attRows: unknown[][] = [];
    let resN = 0;

    for (let w = -historyWeeks; w <= futureWeeks; w++) {
      const list = weeks[w + historyWeeks];
      const futureScale = w === 0 ? 1 : w > 0 ? (w === 1 ? 0.5 : 0.2) : 1;
      for (const m of members) {
        let n = rng.poisson(weeklyRate(m, w) * futureScale * 1.4);
        if (m.archetype === "intro") n = Math.min(n, Math.max(0, 3 - m.classesUsed));
        if (m.membershipStatus === "frozen" && w >= -3) n = 0;
        if (m.membershipStatus === "canceled" && m.archetype === "lapsed" && w >= m.lapseWeek) n = 0;
        for (let k = 0; k < n; k++) {
          const candidates = list.filter((c) => c.status !== "canceled" && !m.reserved.has(c.id) && !m.busy.has(c.starts.getTime()) && c.starts > m.joinedAt);
          if (candidates.length === 0) break;
          const chosen = rng.weighted(candidates, (c) => {
            if (c.booked >= c.bookable && c.starts < now) return 0;
            const fullness = c.booked >= c.bookable ? 0.25 : Math.sqrt(1 - c.booked / c.bookable);
            return (m.studio === c.studio ? 1 : 0.12) * (m.prefs.includes(c.pref) ? 1 : 0.3) *
              (m.instructors.includes(c.instructorId) ? 1.6 : 1) * Math.pow(c.pop, 2.4) * fullness + 1e-6;
          });
          const past = chosen.starts < now;
          const full = chosen.booked >= chosen.bookable;
          if (full && (past || !rng.chance(0.3))) continue;
          m.reserved.add(chosen.id);
          m.busy.add(chosen.starts.getTime());
          m.classesUsed++;

          const leadH = Math.max(1, -Math.log(1 - rng.next()) * 30);
          let bookedAt = addHours(chosen.starts, -leadH);
          if (bookedAt > now) bookedAt = addHours(now, -rng.int(1, 48));
          if (bookedAt < m.joinedAt) bookedAt = addMinutes(m.joinedAt, 5);
          const payment = m.membership === "none" ? "unknown" : m.membership;
          const channel = rng.weighted([["app", 60], ["web", 30], ["frontdesk", 7], ["classpass", 3]] as [string, number][], (x) => x[1])[0];
          const rid = rng.uuid();
          const ext = `res-${String(++resN).padStart(6, "0")}`;

          if (full) { // future class already full: waitlisted
            resRows.push([rid, orgId, "demo", ext, chosen.id, m.id, chosen.locationId, "waitlisted", bookedAt.toISOString(), null, channel, payment]);
            continue;
          }
          const roll = rng.next();
          if (past && roll < 0.08) { // cancellation
            const late = rng.chance(0.25);
            const canceledAt = addHours(chosen.starts, late ? -rng.int(1, 10) : -rng.int(12, 72));
            resRows.push([rid, orgId, "demo", ext, chosen.id, m.id, chosen.locationId, late ? "late_canceled" : "canceled",
              bookedAt.toISOString(), (canceledAt < bookedAt ? addMinutes(bookedAt, 30) : canceledAt).toISOString(), channel, payment]);
            continue;
          }
          if (!past && roll < 0.04) { // future cancellation (frees the spot)
            resRows.push([rid, orgId, "demo", ext, chosen.id, m.id, chosen.locationId, "canceled",
              bookedAt.toISOString(), addMinutes(bookedAt, rng.int(30, 600)).toISOString(), channel, payment]);
            continue;
          }
          chosen.booked++;
          resRows.push([rid, orgId, "demo", ext, chosen.id, m.id, chosen.locationId, "confirmed", bookedAt.toISOString(), null, channel, payment]);
          if (past) {
            const noShow = roll < 0.13;
            attRows.push([rng.uuid(), orgId, "demo", `att-${ext}`, rid, chosen.id, m.id, chosen.locationId,
              noShow ? "no_show" : "checked_in",
              (noShow ? addMinutes(chosen.starts, 15) : addMinutes(chosen.starts, -rng.int(0, 9))).toISOString(),
              noShow ? true : !rng.chance(0.02)]);
          }
        }
      }
    }
    await bulkInsert(tx, "classes",
      ["id", "organization_id", "source", "external_id", "location_id", "room_id", "class_type_id", "instructor_id", "starts_at", "ends_at", "capacity", "bookable_capacity", "status"],
      classes.map((c) => [c.id, orgId, "demo", c.ext, c.locationId, c.roomId, c.typeId, c.instructorId, c.starts.toISOString(), c.ends.toISOString(), c.capacity, c.bookable, c.status]));
    await bulkInsert(tx, "reservations",
      ["id", "organization_id", "source", "external_id", "class_id", "member_id", "location_id", "status", "booked_at", "canceled_at", "booking_channel", "payment_type"], resRows);
    await bulkInsert(tx, "attendance_events",
      ["id", "organization_id", "source", "external_id", "reservation_id", "class_id", "member_id", "location_id", "status", "occurred_at", "verified"], attRows);
    counts.reservations = resRows.length;
    counts.attendance_events = attRows.length;

    // ----------------------------------------------------------------- memberships & purchases
    const snapRows: unknown[][] = [];
    const purchaseRows: unknown[][] = [];
    let pn = 0;
    const PRICE = { unlimited: 18900, class_pack: 22000, intro: 4900, drop_in: 3000 }; // demo values only
    for (const m of members) {
      const planName = m.membership === "unlimited" ? "Demo Unlimited" : m.membership === "class_pack" ? "Demo 10-Class Pack" : m.membership === "intro_offer" ? "Demo Intro Offer (3 classes)" : m.membership === "drop_in" ? "Demo Drop-in" : null;
      snapRows.push([rng.uuid(), orgId, m.id, "demo", `ms-${m.ext}`, m.membership, planName, m.membershipStatus,
        m.joinedAt.toISOString(), m.membership === "intro_offer" ? addDays(m.joinedAt, 30).toISOString() : null,
        m.credits, m.membership === "unlimited" ? PRICE.unlimited : m.membership === "class_pack" ? PRICE.class_pack : m.membership === "intro_offer" ? PRICE.intro : null, now.toISOString()]);
      const add = (kind: string, desc: string, cents: number, when: Date, credits: number | null) =>
        purchaseRows.push([rng.uuid(), orgId, "demo", `pur-${String(++pn).padStart(6, "0")}`, m.id, locIds[m.studio], when.toISOString(), kind, `${desc} (demo pricing)`, cents, credits]);
      if (m.membership === "unlimited") {
        const endWeek = m.archetype === "lapsed" && m.membershipStatus !== "active" ? m.lapseWeek : futureWeeks;
        for (let mo = -3; mo <= 0; mo++) {
          const when = addDays(now, mo * 30);
          if (when > m.joinedAt && when < addDays(weekStart0, endWeek * 7)) add("membership", "Unlimited membership", PRICE.unlimited, when, null);
        }
      } else if (m.membership === "class_pack") {
        for (let p = 0; p < rng.int(1, 3); p++) add("class_pack", "10-class pack", PRICE.class_pack, addDays(now, -rng.int(5, 70)), 10);
      } else if (m.membership === "intro_offer") add("intro_offer", "Intro offer", PRICE.intro, m.joinedAt, 3);
      else if (m.membership === "drop_in") for (let p = 0; p < Math.min(m.classesUsed, 6); p++) add("drop_in", "Drop-in class", PRICE.drop_in, addDays(now, -rng.int(2, 65)), 1);
    }
    await bulkInsert(tx, "membership_snapshots",
      ["id", "organization_id", "member_id", "source", "external_id", "membership_type", "plan_name", "status", "started_at", "ends_at", "credits_remaining", "price_cents", "as_of"], snapRows);
    await bulkInsert(tx, "purchase_records",
      ["id", "organization_id", "source", "external_id", "member_id", "location_id", "purchased_at", "kind", "description", "amount_cents", "class_credits"], purchaseRows);
    counts.purchases = purchaseRows.length;

    // ----------------------------------------------------------------- consent variations
    const prefRows: unknown[][] = [];
    const suppression: unknown[][] = [];
    const pickStatus = (rng_: Rng, optIn: number, optOut: number) => { const r = rng_.next(); return r < optIn ? "opted_in" : r < optIn + optOut ? "opted_out" : "unknown"; };
    for (const [i, m] of members.entries()) {
      const email = pickStatus(rng, 0.55, 0.07);
      const sms = pickStatus(rng, 0.28, 0.08);
      prefRows.push([rng.uuid(), orgId, m.id, "email", "promotional", email, email === "unknown" ? null : "demo_signup", email === "unknown" ? null : "v1"]);
      prefRows.push([rng.uuid(), orgId, m.id, "sms", "promotional", sms, sms === "unknown" ? null : "demo_signup", sms === "unknown" ? null : "v1"]);
      prefRows.push([rng.uuid(), orgId, m.id, "email", "transactional", "opted_in", "booking", null]);
      if (email === "opted_out") suppression.push([rng.uuid(), orgId, "email", sha256(`${m.first}.${m.last}.${i + 1}@example.test`.toLowerCase()), "unsubscribe"]);
    }
    await bulkInsert(tx, "communication_preferences",
      ["id", "organization_id", "member_id", "channel", "category", "status", "source", "consent_text_version"], prefRows);
    await bulkInsert(tx, "suppression_lists", ["id", "organization_id", "channel", "address_hash", "reason"], suppression);
    counts.consent_rows = prefRows.length;

    await seedLoyaltyProgram(tx, orgId);
    await seedConnectionsAndTemplates(tx, orgId, now);

    // ----------------------------------------------------------------- loyalty enrolment (real engine path)
    const rate = opts.enrollmentRate ?? 0.55;
    let enrolled = 0;
    for (const m of members) {
      const likelihood = m.archetype === "core" ? 0.85 : m.archetype === "regular" ? 0.65 : m.archetype === "casual" ? 0.4 : m.archetype === "declining" ? 0.5 : m.archetype === "lapsed" ? 0.2 : 0.35;
      if (!rng.chance(likelihood * (rate / 0.55))) continue;
      await enrollMember(tx, { organizationId: orgId, memberId: m.id, now: addDays(now, -rng.int(7, 49)) });
      enrolled++;
    }
    counts.loyalty_accounts = enrolled;
    return { organizationId: orgId, slug: "oak-cliff-pilates-demo", locationIds: locIds, staff, counts } satisfies SeedResult;
  });
  return result;
}

async function seedLoyaltyProgram(tx: Queryable, orgId: string) {
  const programId = crypto.randomUUID();
  await tx.query(
    `insert into loyalty_programs (id, organization_id, name, status, cycle_length, stamps_per_class, max_stamp_multiplier, terms)
     values ($1,$2,'OCP Stamp Card','active',10,1,2,$3)`,
    [programId, orgId, "Demo terms: one stamp per verified class attended. Stamps accrue from enrollment. Rewards redeemable at participating studios."]);
  await tx.query(
    `insert into reward_rules (organization_id, program_id, name, description, reward_type, milestone_stamps, fulfillment_cost_cents, retail_value_cents, expiration_days, requires_staff_fulfillment, terms)
     values ($1,$2,'Complimentary grip socks','Pick up a pair at the front desk.','grip_socks',5,$3,$4,90,false,'Demo cost assumptions'),
            ($1,$2,'Complimentary guest pass','Bring a friend to class on us.','guest_pass',10,$5,$5,120,true,'Staff grants the pass in Arketa; redemption is not automatic.')`,
    [orgId, programId, DEFAULT_COST_CONFIG.rewardCosts.gripSocksCostCents, DEFAULT_COST_CONFIG.rewardCosts.gripSocksRetailCents, DEFAULT_COST_CONFIG.rewardCosts.guestPassOpportunityCents]);
}

async function seedConnectionsAndTemplates(tx: Queryable, orgId: string, now: Date) {
  for (const t of DEFAULT_TEMPLATES)
    await tx.query(
      `insert into notification_templates (organization_id, key, channel, kind, version, name, subject, body) values ($1,$2,$3,$4,1,$5,$6,$7)`,
      [orgId, t.key, t.channel, t.kind, t.name, t.subject ?? null, t.body]);
  for (const provider of ["arketa", "csv", "resend", "twilio", "apple_wallet", "google_wallet"]) {
    await tx.query(
      `insert into integration_connections (organization_id, provider, mode, status, last_health_at, health)
       values ($1,$2,'mock','demo',$3,$4::jsonb)`,
      [orgId, provider, now.toISOString(), JSON.stringify({ note: "Demonstration mode: fixtures only, no live credentials." })]);
  }
  const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1)).toISOString().slice(0, 10);
  await tx.query("insert into campaign_budgets (organization_id, month, budget_cents) values ($1,$2,50000)", [orgId, month]);
}
