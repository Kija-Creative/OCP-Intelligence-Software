import "server-only";
import { unstable_rethrow } from "next/navigation";
import { ZodError } from "zod";
import { getDb } from "@/lib/database";
import type { Database } from "@/lib/database/types";
import { assertStaff } from "@/lib/auth/session";
import type { StaffSession } from "@/lib/auth/session";
import { PermissionError, type Permission } from "@/lib/auth/permissions";
import { logger } from "@/lib/logging/logger";
import { CampaignError } from "@/modules/campaigns/service";
import { CommandError, type StaffPrincipal } from "@/modules/campaigns/commands";
import { SettingsError, type SettingsPrincipal } from "@/modules/settings/service";
import type { ActionState } from "./action-types";

/**
 * Wraps every dashboard server action: permission is checked FIRST (on the server, from the session
 * re-read from the database), Zod/engine/settings errors become friendly messages, and anything
 * unexpected is logged without detail and reported generically. Next.js control-flow errors
 * (redirect, notFound) are re-thrown untouched.
 */
export interface ActionContext {
  session: StaffSession;
  db: Database;
  /** Principal for campaign commands (studio-scoped for restricted managers). */
  campaign: StaffPrincipal;
  /** Principal for settings commands. */
  settings: SettingsPrincipal;
}

export interface ActionSuccess { message: string; details?: string[] }

export async function runAction(permission: Permission, fn: (c: ActionContext) => Promise<ActionSuccess>): Promise<ActionState> {
  try {
    const session = await assertStaff(permission);
    const db = await getDb();
    const out = await fn({
      session, db,
      campaign: { orgId: session.orgId, userId: session.userId, role: session.role, locationIds: session.locationIds },
      settings: { orgId: session.orgId, userId: session.userId, role: session.role },
    });
    return { ok: true, message: out.message, details: out.details };
  } catch (e) {
    unstable_rethrow(e);
    if (e instanceof PermissionError) return { ok: false, message: "You do not have permission to do this, or your session has ended. Sign in again if the problem continues." };
    if (e instanceof CommandError || e instanceof SettingsError) {
      const issues = e.issues;
      return { ok: false, message: e.message, fieldErrors: Object.keys(issues).length ? issues : undefined };
    }
    if (e instanceof CampaignError) return { ok: false, message: e.message };
    if (e instanceof ZodError) return { ok: false, message: e.issues[0]?.message ?? "Some of the details are not valid." };
    logger.error("dashboard action failed", { permission, error: e instanceof Error ? e.message : String(e) });
    return { ok: false, message: "Something went wrong and nothing was changed. Please try again; if it keeps happening, contact support." };
  }
}
