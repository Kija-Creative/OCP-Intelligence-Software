"use server";

import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { z } from "zod";
import { getAuthMode, isDemoData } from "@/config/env";
import { getDb } from "@/lib/database";
import { ensureDemoReady } from "@/lib/demo";
import { MEMBER_COOKIE, MEMBER_SESSION_TTL, issueMemberSessionToken, sessionCookieOptions } from "@/lib/auth/session";
import { resolveDemoMember } from "@/modules/loyalty/portal";

/** Clears the member session cookie. Always allowed; the next visit needs a fresh secure link. */
export async function signOutMember() {
  (await cookies()).delete(MEMBER_COOKIE);
  redirect("/member/signed-out");
}

/**
 * DEMONSTRATION ONLY. Signs in as a seeded, synthetic member so the portal can be explored without a
 * secure link. Refuses unless this deployment runs on the embedded demo database AND demo auth is on,
 * and only ever assumes a member flagged is_demo in an organization flagged is_demo.
 */
export async function demoMemberSignIn(formData: FormData) {
  if (!isDemoData() || getAuthMode() !== "demo") throw new Error("Demo member sign-in is not available");
  const memberId = z.uuid().parse(formData.get("memberId"));
  await ensureDemoReady();
  const target = await resolveDemoMember(await getDb(), memberId);
  if (!target) throw new Error("Unknown demo member");
  (await cookies()).set(MEMBER_COOKIE, issueMemberSessionToken(target.memberId, target.organizationId), sessionCookieOptions(MEMBER_SESSION_TTL));
  redirect("/member");
}
