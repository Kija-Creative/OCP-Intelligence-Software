import "server-only";
import { connection } from "next/server";
import { getDb } from "@/lib/database";
import { withActor, type Actor } from "@/lib/database/actor";
import type { Database, Queryable } from "@/lib/database/types";
import { DEFAULT_BRANDING, mergeConfig, type OrgBranding } from "@/config/defaults";
import { isDemoData } from "@/config/env";
import { requireMember, requireStaff, type MemberSession, type StaffSession } from "@/lib/auth/session";
import type { Permission } from "@/lib/auth/permissions";
import { addDays } from "@/lib/time";

export interface OrgView {
  id: string;
  name: string;
  slug: string;
  isDemo: boolean;
  tz: string;
  branding: OrgBranding;
  promotionalSendingEnabled: boolean;
}

export async function loadOrgView(q: Queryable, orgId: string): Promise<OrgView> {
  const { rows } = await q.query<{ id: string; name: string; slug: string; is_demo: boolean; timezone: string; branding: unknown; promotional_sending_enabled: boolean }>(
    `select o.id, o.name, o.slug, o.is_demo, s.timezone, s.branding, s.promotional_sending_enabled
       from organizations o join organization_settings s on s.organization_id = o.id where o.id = $1`, [orgId]);
  const r = rows[0];
  if (!r) throw new Error("Organization not found");
  return { id: r.id, name: r.name, slug: r.slug, isDemo: r.is_demo, tz: r.timezone, branding: mergeConfig(DEFAULT_BRANDING, r.branding), promotionalSendingEnabled: r.promotional_sending_enabled };
}

export interface StaffContext {
  session: StaffSession;
  db: Database;
  actor: Actor;
  org: OrgView;
  now: Date;
  /** Run queries as the signed-in staff member: row-level security applies. */
  run<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  /** Studios the member is restricted to (undefined = all studios). */
  locationScope: string[] | undefined;
  isDemoData: boolean;
}

/** Everything a staff page needs. Redirects anonymous users; enforces the permission when given. */
export async function staffContext(permission?: Permission): Promise<StaffContext> {
  await connection(); // request-time data: never prerendered
  const session = await requireStaff(permission);
  const db = await getDb();
  const actor: Actor = { kind: "staff", userId: session.userId };
  const org = await loadOrgView(db, session.orgId);
  return {
    session, db, actor, org, now: new Date(),
    run: (fn) => withActor(db, actor, fn),
    locationScope: session.locationIds.length ? session.locationIds : undefined,
    isDemoData: isDemoData() || org.isDemo,
  };
}

export interface MemberContext {
  session: MemberSession;
  db: Database;
  actor: Actor;
  org: OrgView;
  now: Date;
  run<T>(fn: (tx: Queryable) => Promise<T>): Promise<T>;
  isDemoData: boolean;
}

export async function memberContext(): Promise<MemberContext> {
  await connection();
  const session = await requireMember();
  const db = await getDb();
  const actor: Actor = { kind: "member", memberId: session.memberId };
  const org = await loadOrgView(db, session.orgId);
  return { session, db, actor, org, now: new Date(), run: (fn) => withActor(db, actor, fn), isDemoData: isDemoData() || org.isDemo };
}

export interface DateRange { from: Date; to: Date; days: number; label: string }

/** Parses `?range=7|28|90` (default 28) relative to now. */
export function parseRange(raw: string | string[] | undefined, now: Date): DateRange {
  const v = Number(Array.isArray(raw) ? raw[0] : raw);
  const days = [7, 28, 90].includes(v) ? v : 28;
  return { from: addDays(now, -days), to: addDays(now, 14), days, label: `Last ${days} days` };
}

export const one = <T,>(arr: T[]): T | undefined => arr[0];
