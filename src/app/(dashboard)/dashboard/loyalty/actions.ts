"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { assertStaff, type StaffSession } from "@/lib/auth/session";
import { getDb } from "@/lib/database";
import { withActor } from "@/lib/database/actor";
import type { Database, Queryable } from "@/lib/database/types";
import {
  AdminError, createPromotion, createRewardRule, endPromotion, fieldErrors, formDataToObject, isUuid, programSchema, promotionSchema, rewardRuleSchema,
  updateProgram, updateRewardRule,
} from "@/modules/loyalty/admin";
import type { FormState } from "@/components/loyalty/staff/types";

type Staff = { kind: "staff"; userId: string };

/**
 * Every program-management action: permission first (fails loudly), then Zod, then the audited module call.
 * Validation and domain errors come back as form state; anything unexpected is thrown (and not leaked to the form).
 */
async function guarded(formData: FormData, work: (c: { session: StaffSession; db: Database; actor: Staff; values: Record<string, string | string[]> }) => Promise<string>): Promise<FormState> {
  const session = await assertStaff("rewards.manage");
  const db = await getDb();
  const values = formDataToObject(formData);
  try {
    const message = await work({ session, db, actor: { kind: "staff", userId: session.userId }, values });
    revalidatePath("/dashboard/loyalty");
    revalidatePath("/dashboard/loyalty/program");
    revalidatePath("/dashboard/rewards");
    return { status: "ok", message };
  } catch (e) {
    if (e instanceof z.ZodError) return { status: "error", message: "Please fix the highlighted fields.", fieldErrors: fieldErrors(e), values };
    if (e instanceof AdminError) return { status: "error", message: e.message, values };
    if ((e as { code?: string }).code === "42501") return { status: "error", message: "Your role is not permitted to make this change.", values };
    throw e;
  }
}

const inTx = <T,>(db: Database, actor: Staff, fn: (tx: Queryable) => Promise<T>) => withActor(db, actor, fn);

export async function updateProgramAction(_prev: FormState, formData: FormData): Promise<FormState> {
  return guarded(formData, async ({ session, db, actor, values }) => {
    const parsed = programSchema.parse(values);
    const r = await updateProgram(db, actor, { organizationId: session.orgId, values: parsed });
    if (r.changed.length === 0) return "Nothing changed.";
    return r.requeued === null
      ? "Program saved."
      : `Program saved. ${r.requeued} previously ineligible check-in${r.requeued === 1 ? " was" : "s were"} queued for re-evaluation; stamps are awarded when the next loyalty run processes them.`;
  });
}

/** Creates a reward rule, or updates one when `ruleId` is present. */
export async function saveRewardRuleAction(_prev: FormState, formData: FormData): Promise<FormState> {
  return guarded(formData, async ({ session, db, actor, values }) => {
    const parsed = rewardRuleSchema.parse(values);
    const ruleId = typeof values.ruleId === "string" ? values.ruleId : "";
    if (ruleId) {
      if (!isUuid(ruleId)) throw new AdminError("not_found", "Reward rule not found.");
      const r = await inTx(db, actor, (tx) => updateRewardRule(tx, actor, { organizationId: session.orgId, ruleId, values: parsed }));
      return r.changed.length ? "Reward saved. New cost and retail values apply to rewards issued from now on; rewards already issued keep their cost." : "Nothing changed.";
    }
    await inTx(db, actor, (tx) => createRewardRule(tx, actor, { organizationId: session.orgId, values: parsed }));
    return "Reward added.";
  });
}

export async function createPromotionAction(_prev: FormState, formData: FormData): Promise<FormState> {
  return guarded(formData, async ({ session, db, actor, values }) => {
    const parsed = promotionSchema.parse(values);
    await inTx(db, actor, (tx) => createPromotion(tx, actor, { organizationId: session.orgId, values: parsed }));
    return "Promotion created. It applies to bookings made inside its window; members see the published terms.";
  });
}

export async function endPromotionAction(_prev: FormState, formData: FormData): Promise<FormState> {
  return guarded(formData, async ({ session, db, actor, values }) => {
    const promotionId = typeof values.promotionId === "string" ? values.promotionId : "";
    const r = await inTx(db, actor, (tx) => endPromotion(tx, actor, { organizationId: session.orgId, promotionId }));
    return r.status === "canceled" ? "Promotion canceled before it started." : "Promotion ended. No new bookings will be enrolled; members already enrolled keep their bonus.";
  });
}
