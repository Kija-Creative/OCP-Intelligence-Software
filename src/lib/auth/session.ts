import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { connection } from "next/server";
import { redirect } from "next/navigation";
import { createServerClient } from "@supabase/ssr";
import { getAuthMode, getEnv } from "@/config/env";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { signToken, verifyToken } from "@/lib/security/crypto";
import { hasPermission, PermissionError, type Permission, type Role } from "./permissions";

export const DEMO_COOKIE = "ocp_demo_session";
export const MEMBER_COOKIE = "ocp_member_session";
export const DEMO_SESSION_TTL = 8 * 3600;
export const MEMBER_SESSION_TTL = 30 * 86400;

export interface StaffSession {
  kind: "staff";
  userId: string;
  email: string;
  name: string;
  orgId: string;
  orgName: string;
  role: Exclude<Role, "member">;
  /** Studios this person may access. Empty for owner/admin/analyst (all studios). */
  locationIds: string[];
  isDemoUser: boolean;
}

export interface MemberSession {
  kind: "member";
  memberId: string;
  orgId: string;
  firstName: string;
}

const secureCookie = () => getEnv().appEnv !== "development";

export const sessionCookieOptions = (maxAge: number) => ({
  httpOnly: true, sameSite: "lax" as const, secure: secureCookie(), path: "/", maxAge,
});

export function issueDemoSessionToken(userId: string): string {
  return signToken({ u: userId }, "demo-session", DEMO_SESSION_TTL);
}

export function issueMemberSessionToken(memberId: string, orgId: string): string {
  return signToken({ m: memberId, o: orgId }, "member-session", MEMBER_SESSION_TTL);
}

/** Short-lived secure link sent to a member (exchanged for a session cookie on first click). */
export function issueMemberLinkToken(memberId: string, orgId: string, ttlSeconds = 7 * 86400): string {
  return signToken({ m: memberId, o: orgId }, "member-link", ttlSeconds);
}

export const verifyMemberLinkToken = (t: string) => verifyToken<{ m: string; o: string }>(t, "member-link");

async function resolveStaffUserId(): Promise<string | null> {
  const mode = getAuthMode();
  if (mode === "disabled") return null;
  const jar = await cookies();
  if (mode === "demo") {
    const t = jar.get(DEMO_COOKIE)?.value;
    if (!t) return null;
    const v = verifyToken<{ u: string }>(t, "demo-session");
    return v.ok ? v.payload.u : null;
  }
  const env = getEnv();
  const supabase = createServerClient(env.NEXT_PUBLIC_SUPABASE_URL!, env.NEXT_PUBLIC_SUPABASE_ANON_KEY!, {
    cookies: { getAll: () => jar.getAll(), setAll: () => { /* refresh happens in proxy.ts */ } },
  });
  // getUser() validates the JWT with Supabase Auth; never trust an unverified cookie.
  const { data, error } = await supabase.auth.getUser();
  return error || !data.user ? null : data.user.id;
}

/**
 * The signed-in staff member, or null. Authorisation data (role, studios, active flag) is
 * re-read from the database on EVERY request, so removing someone takes effect immediately.
 */
export const getStaffSession = cache(async (): Promise<StaffSession | null> => {
  await connection(); // request-time only: ensureDemoReady() reads the clock to seed, which must never happen while prerendering
  await ensureDemoReady();
  const userId = await resolveStaffUserId();
  if (!userId) return null;
  const db = await getDb();
  const { rows } = await db.query<{
    organization_id: string; org_name: string; role: StaffSession["role"]; location_ids: string[]; email: string; full_name: string; is_demo: boolean;
  }>(
    `select m.organization_id, o.name as org_name, m.role, m.location_ids, u.email, u.full_name, u.is_demo
       from organization_memberships m join organizations o on o.id = m.organization_id and o.status = 'active'
       join staff_users u on u.id = m.user_id
      where m.user_id = $1 and m.is_active
      order by (select rank from staff_roles r where r.role = m.role) desc limit 1`, [userId]);
  const r = rows[0];
  if (!r) return null;
  return { kind: "staff", userId, email: r.email, name: r.full_name, orgId: r.organization_id, orgName: r.org_name, role: r.role, locationIds: r.location_ids, isDemoUser: r.is_demo };
});

export const getMemberSession = cache(async (): Promise<MemberSession | null> => {
  await connection();
  await ensureDemoReady();
  const jar = await cookies();
  const t = jar.get(MEMBER_COOKIE)?.value;
  if (!t) return null;
  const v = verifyToken<{ m: string; o: string }>(t, "member-session");
  if (!v.ok) return null;
  const db = await getDb();
  const { rows } = await db.query<{ first_name: string }>("select first_name from members where id = $1 and organization_id = $2", [v.payload.m, v.payload.o]);
  return rows[0] ? { kind: "member", memberId: v.payload.m, orgId: v.payload.o, firstName: rows[0].first_name } : null;
});

/** For pages/actions: redirects anonymous visitors to the login page. */
export async function requireStaff(permission?: Permission): Promise<StaffSession> {
  const s = await getStaffSession();
  if (!s) redirect("/login");
  if (permission && !hasPermission(s.role, permission)) redirect("/dashboard/forbidden");
  return s;
}

/** For server actions that must fail loudly (not redirect) when a permission is missing. */
export async function assertStaff(permission: Permission): Promise<StaffSession> {
  const s = await getStaffSession();
  if (!s) throw new PermissionError(permission);
  if (!hasPermission(s.role, permission)) throw new PermissionError(permission);
  return s;
}

export async function requireMember(): Promise<MemberSession> {
  const s = await getMemberSession();
  if (!s) redirect("/member/signed-out");
  return s;
}
