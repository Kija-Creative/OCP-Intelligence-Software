import { renderToStaticMarkup } from "react-dom/server";
import type { ReactElement } from "react";
import type { Database } from "@/lib/database/types";
import { withActor } from "@/lib/database/actor";
import { DEFAULT_BRANDING } from "@/config/defaults";
import type { StaffContext } from "@/lib/context";
import type { StaffSession } from "@/lib/auth/session";

/**
 * Lets tests render the real dashboard pages (server components) against a test database as a
 * given staff member, with row-level security applied exactly as in the app. Only the request
 * plumbing (cookies, redirects) is replaced.
 */
export function makeStaffContext(db: Database, o: { orgId: string; userId: string; role: StaffSession["role"]; locationIds?: string[]; now: Date }): StaffContext {
  const locationIds = o.locationIds ?? [];
  const session: StaffSession = { kind: "staff", userId: o.userId, email: "staff@test.test", name: "Test Staff", orgId: o.orgId, orgName: "Test Org", role: o.role, locationIds, isDemoUser: false };
  const actor = { kind: "staff", userId: o.userId } as const;
  return {
    session, db, actor, now: o.now, isDemoData: false,
    org: { id: o.orgId, name: "Test Org", slug: "test", isDemo: true, tz: "America/Chicago", branding: DEFAULT_BRANDING, promotionalSendingEnabled: false },
    run: (fn) => withActor(db, actor, fn),
    locationScope: locationIds.length ? locationIds : undefined,
  };
}

/** Renders the element a page returns (all child components are synchronous or client components). */
export const html = (el: ReactElement) => renderToStaticMarkup(el);

/** Next's notFound()/redirect() throw errors carrying a digest. */
export const digestOf = (e: unknown) => String((e as { digest?: string }).digest ?? "");
export async function thrownDigest(p: Promise<unknown>): Promise<string> {
  try {
    await p;
  } catch (e) {
    return digestOf(e) || String((e as Error).message);
  }
  return "";
}
