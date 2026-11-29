"use server";

import { revalidatePath } from "next/cache";
import { getDb } from "@/lib/database";
import { assertStaff } from "@/lib/auth/session";
import { PermissionError } from "@/lib/auth/permissions";
import { rateLimit } from "@/lib/security/rate-limit";
import type { ActionState } from "@/components/members/action-state";
import { RISK_LABELS, RISK_CLASSES, runRiskEvaluation } from "@/modules/reporting/members";

/** Recomputes risk snapshots for the organization now, instead of waiting for the scheduled job. */
export async function runRiskEvaluationAction(): Promise<ActionState> {
  try {
    const staff = await assertStaff("campaigns.manage");
    // The evaluation reads every member's attendance: a per-instance speed bump against repeat clicks.
    const limit = rateLimit(`risk-eval:${staff.orgId}`, 3, 5 * 60_000);
    if (!limit.allowed) return { ok: false, message: `Risk was just evaluated. Try again in ${limit.retryAfterSeconds} seconds.` };
    const res = await runRiskEvaluation(await getDb(), { organizationId: staff.orgId, staffUserId: staff.userId });
    revalidatePath("/dashboard/retention");
    revalidatePath("/dashboard");
    const parts = RISK_CLASSES.map((k) => `${res.byClass[k]} ${RISK_LABELS[k].toLowerCase()}`).join(", ");
    return { ok: true, message: `Evaluated ${res.evaluated} members as of ${res.asOf}: ${parts}.` };
  } catch (e) {
    if (e instanceof PermissionError) return { ok: false, message: "You do not have permission to run the risk evaluation." };
    return { ok: false, message: "The risk evaluation could not be completed. Nothing was partially applied; please try again." };
  }
}
